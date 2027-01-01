/**
 * Golf Dash — Google Sheets backend  ·  v2
 * ----------------------------------------
 * Adds: per-tee ratings, a reusable player roster, and automatic installation
 * of the Rounds-tab formulas (no more hand-pasting ARRAYFORMULAs).
 *
 * UPGRADING FROM v1
 *   1. Replace the whole Code.gs with this file, save.
 *   2. Run migrateToV2() once from the editor.  It is non-destructive: your
 *      existing courses are split into Courses + Tees, and everything else is
 *      left alone.  Safe to re-run.
 *   3. Deploy → Manage deployments → pencil → Version: New version → Deploy.
 *      Editing and saving alone does NOT update the live URL.
 *
 * The client must POST with NO Content-Type header, so the browser sends
 * text/plain and skips the CORS preflight that Apps Script cannot answer.
 */

// ── Tabs ───────────────────────────────────────────────────────────────────

var TAB = {
  courses:  'Courses',
  tees:     'Tees',
  players:  'Players',
  rounds:   'App_Rounds',
  rplayers: 'App_Players',
  settings: 'Settings',
  log:      'Rounds',       // human-readable log feeding Handicap + Stats
  ngap:     'NGAP_Scores'   // the official record, pulled from ngapwhs.com
};

var HEADER_ROW = {
  'Courses': 4, 'Tees': 4, 'Players': 4, 'Rounds': 4, 'NGAP_Scores': 4,
  'App_Rounds': 1, 'App_Players': 1, 'Settings': 1
};

function holeCols_(p) {
  var o = [];
  for (var i = 1; i <= 18; i++) o.push(p + i);
  return o;
}

var HEADERS = {
  // country is LAST on purpose. Inserting a column in the middle of this list
  // silently re-labels every column after it, because migrateToV2 rewrites the
  // header row over data that was written under the old order. New columns are
  // appended, never inserted.
  'Courses': ['course_name', 'holes', 'pars', 'hole_handicaps', 'notes', 'country'],
  'Tees':    ['course_name', 'tee', 'course_rating', 'slope_rating', 'par', 'yardage', 'notes'],
  'Players': ['player_id', 'first_name', 'last_name', 'ngap_number',
              'handicap_index', 'default_tee', 'hi_updated', 'last_played', 'notes'],
  'App_Rounds': ['id', 'date', 'course_name', 'holes', 'game_type', 'game_options',
                 'pars', 'hole_handicaps', 'status', 'event_id', 'updated_at',
                 'owner_email'],
  'Users': ['email', 'name', 'role', 'status', 'player_id', 'first_seen', 'last_seen', 'notes'],
  'Audit': ['at', 'email', 'action', 'round_id', 'ms', 'outcome', 'detail'],
  'App_Players': ['id', 'round_id', 'player_id', 'name', 'tee', 'course_rating',
                  'slope_rating', 'par', 'handicap_index', 'course_handicap',
                  'position', 'in_game'].concat(holeCols_('h')).concat(holeCols_('p'))
                               .concat(holeCols_('x'))   // penalty strokes
                               .concat(holeCols_('f'))   // fairway: hit/left/right
                               .concat(holeCols_('m'))   // mishit off the tee
                               .concat(holeCols_('t')),  // par-3 tee miss: short/long/left/right
  'Settings': ['key', 'value'],
  'NGAP_Scores': ['score_id', 'play_date', 'course', 'tee', 'course_rating',
                  'slope', 'adjusted_gross', 'hc_diff', 'handicap_index',
                  'course_handicap', 'stableford', 'pcc', 'nine_hole',
                  'counted', 'competition', 'my_gross', 'match']
};

var TEE_ORDER = ['Black', 'Gold', 'Blue', 'White', 'Silver', 'Red'];

/**
 * Settings every signed-in user may read. Everything else — the WHS index,
 * the NGAP sync timestamp — belongs to the owner alone.
 */
var SHARED_SETTINGS = {};

// ── Entry point ────────────────────────────────────────────────────────────

function doPost(e) {
  try {
    var req = JSON.parse(e.postData.contents);

    // Signing in is the one action that runs without credentials
    if (req.action === 'authenticate') {
      return json_({ ok: true, data: authenticate_(req.payload || {}) });
    }
    if (req.action === 'signOut') {
      return json_({ ok: true, data: revokeSession_(req.session) });
    }

    var actor = actorFor_(req);
    if (!actor) return json_({ ok: false, error: 'unauthorized' });

    var started = Date.now();
    try {
      var data = route_(req.action, req.payload || {}, actor);
      audit_(actor, req.action, req.payload, Date.now() - started, 'ok', '');
      return json_({ ok: true, data: data });
    } catch (inner) {
      audit_(actor, req.action, req.payload, Date.now() - started, 'error',
             String((inner && inner.message) || inner));
      throw inner;
    }
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

// ── Authentication ─────────────────────────────────────────────────────────
//
// Two ways in, both accepted:
//   session  a token this script minted after verifying a Google sign-in
//   secret   the original shared secret, kept as a fallback so a problem with
//            Google sign-in cannot lock you out of your own data
//
// Set GOOGLE_CLIENT_ID below and OWNER_EMAIL in Script Properties.

var GOOGLE_CLIENT_ID =
  '667310518129-f9p6e6rerc9efnpmciob1km16hn5lthv.apps.googleusercontent.com';

var SESSION_DAYS = 30;

function authorized_(req) {
  return !!actorFor_(req);
}

/**
 * Who is making this request.
 *
 * Returns { email, role, name } or null. The legacy shared secret maps to the
 * owner as admin, so an old device that still has it keeps working.
 */
function actorFor_(req) {
  if (req.session) {
    var u = sessionUser_(req.session);
    if (u) return u;
  }
  var secret = PropertiesService.getScriptProperties().getProperty('SHARED_SECRET');
  if (secret && req.secret === secret) {
    return { email: ownerEmail_(), role: 'admin', name: 'Owner' };
  }
  return null;
}

function ownerEmail_() {
  return String(PropertiesService.getScriptProperties()
    .getProperty('OWNER_EMAIL') || '').toLowerCase();
}

function isAdmin_(actor) {
  return !!actor && actor.role === 'admin';
}

/** Throw unless the caller is an admin. */
function adminOnly_(actor, what) {
  if (!isAdmin_(actor)) {
    throw new Error('Only Justin can ' + what + '. ' +
                    'You can still add a new course of your own.');
  }
  return true;
}

// ── The user directory ─────────────────────────────────────────────────────

/**
 * Look a user up by email, creating a pending row the first time someone new
 * signs in. The very first account to arrive is the owner, promoted to admin
 * automatically so the sheet's owner cannot lock themselves out.
 */
function findUser_(email) {
  ensureTab_('Users');
  var key = String(email).toLowerCase();
  var rows = readTable_('Users');
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].email).toLowerCase() === key) return rows[i];
  }
  return null;
}

function upsertUser_(u) {
  ensureTab_('Users');
  upsertRow_('Users', 'email', u.email, u);
  return u;
}

/** Run from the editor: approve someone who is waiting. */
function approveUser(email) {
  var u = findUser_(email);
  if (!u) throw new Error('No such user: ' + email);
  u.status = 'approved';
  upsertUser_(u);
  Logger.log(email + ' approved');
  return u;
}

/** Run from the editor: revoke access and kill any live session. */
function blockUser(email) {
  var u = findUser_(email);
  if (!u) throw new Error('No such user: ' + email);
  u.status = 'blocked';
  upsertUser_(u);

  var sessions = loadSessions_(), killed = 0;
  Object.keys(sessions).forEach(function (k) {
    if (String(sessions[k].email).toLowerCase() === String(email).toLowerCase()) {
      delete sessions[k]; killed++;
    }
  });
  saveSessions_(sessions);
  Logger.log(email + ' blocked, ' + killed + ' session(s) ended');
  return u;
}

/** Run from the editor: who has access, and who is waiting. */
function listUsers() {
  var rows = readTable_('Users');
  Logger.log(rows.map(function (u) {
    return [u.status, u.role, u.email, u.name].join('  ');
  }).join('\n') || 'No users yet');
  return rows;
}

/**
 * Verify a Google ID token and mint our own session token.
 *
 * Signature verification needs RS256 against Google's public keys, which Apps
 * Script has no primitive for, so this uses Google's tokeninfo endpoint. Google
 * documents that endpoint as development-and-debugging, and it is rate limited.
 * Calling it once per sign-in rather than once per request keeps the volume
 * negligible — roughly once a month per device.
 */
function authenticate_(p) {
  if (!p.idToken) throw new Error('idToken required');

  var res = UrlFetchApp.fetch(
    'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(p.idToken),
    { muteHttpExceptions: true });

  if (res.getResponseCode() !== 200) throw new Error('Google rejected that sign-in');

  var t;
  try { t = JSON.parse(res.getContentText()); }
  catch (e) { throw new Error('Unexpected response from Google'); }

  if (t.aud !== GOOGLE_CLIENT_ID) throw new Error('Token was issued for another app');
  if (['accounts.google.com', 'https://accounts.google.com'].indexOf(t.iss) < 0) {
    throw new Error('Unexpected token issuer');
  }
  if (Number(t.exp) * 1000 < Date.now()) throw new Error('That sign-in has expired');
  if (String(t.email_verified) !== 'true') throw new Error('Email is not verified');

  // Everything above proves Google vouches for this address. Everything below
  // decides whether this app wants to hear from it.
  var email = String(t.email).toLowerCase();
  var now = new Date().toISOString();
  var firstName = String(t.given_name || (t.name || '').split(' ')[0] || '').trim();
  var user = findUser_(email);

  if (!user) {
    var owner = ownerEmail_();
    var isOwner = owner && email === owner;
    user = {
      email: email,
      name: t.name || firstName,
      role: isOwner ? 'admin' : 'member',
      // The owner lets themselves in; everyone else waits for a human
      status: isOwner ? 'approved' : 'pending',
      player_id: '',
      first_seen: now,
      last_seen: now,
      notes: ''
    };
    upsertUser_(user);
    if (!isOwner) notifyAccessRequest_(user);
  }

  if (String(user.status) === 'blocked') {
    throw new Error('This account no longer has access.');
  }
  if (String(user.status) !== 'approved') {
    throw new Error('Thanks — your request was sent to Justin. ' +
                    'You will be able to sign in once it is approved.');
  }

  user.last_seen = now;
  if (!user.name && t.name) user.name = t.name;
  upsertUser_(user);

  var token = Utilities.getUuid() + Utilities.getUuid();
  var sessions = loadSessions_();
  sessions[token] = {
    email: email,
    role: user.role || 'member',
    name: user.name || '',
    firstName: firstName,
    exp: Date.now() + SESSION_DAYS * 24 * 3600 * 1000
  };
  saveSessions_(pruneSessions_(sessions));

  return {
    session: token, email: email,
    name: user.name || '', firstName: firstName,
    role: user.role || 'member',
    playerId: user.player_id || '',
    expiresInDays: SESSION_DAYS
  };
}

/** Tell the admin somebody is waiting. Quietly ignores a mail failure. */
function notifyAccessRequest_(user) {
  var to = ownerEmail_();
  if (!to) return;
  try {
    MailApp.sendEmail({
      to: to,
      subject: 'Golf Dash — access request from ' + user.email,
      body: [
        user.name + ' <' + user.email + '> tried to sign in to Golf Dash.',
        '',
        'To let them in, open the Apps Script editor and run:',
        '    approveUser("' + user.email + '")',
        '',
        'Or set their row in the Users tab to status = approved.',
        'To refuse, run blockUser("' + user.email + '") or just ignore this.'
      ].join('\n')
    });
  } catch (e) {
    Logger.log('Could not email access request: ' + e);
  }
}

function sessionUser_(token) {
  var sessions = loadSessions_();
  var s = sessions[token];
  if (!s) return null;
  if (s.exp < Date.now()) {
    delete sessions[token];
    saveSessions_(sessions);
    return null;
  }
  return {
    email: String(s.email).toLowerCase(),
    role: s.role || 'member',
    name: s.name || '',
    firstName: s.firstName || ''
  };
}

/** Kept for older call sites. */
function sessionEmail_(token) {
  var u = sessionUser_(token);
  return u ? u.email : null;
}

function revokeSession_(token) {
  if (!token) return { revoked: false };
  var sessions = loadSessions_();
  delete sessions[token];
  saveSessions_(sessions);
  return { revoked: true };
}

function loadSessions_() {
  var raw = PropertiesService.getScriptProperties().getProperty('SESSIONS');
  try { return raw ? JSON.parse(raw) : {}; } catch (e) { return {}; }
}

function saveSessions_(sessions) {
  PropertiesService.getScriptProperties()
    .setProperty('SESSIONS', JSON.stringify(sessions));
}

/** Drop expired entries, and cap the list so the property cannot grow forever. */
function pruneSessions_(sessions) {
  var now = Date.now();
  var live = Object.keys(sessions)
    .filter(function (k) { return sessions[k].exp > now; })
    .sort(function (a, b) { return sessions[b].exp - sessions[a].exp; })
    .slice(0, 200);

  var out = {};
  live.forEach(function (k) { out[k] = sessions[k]; });
  return out;
}

/** Run once from the editor to record which Google account owns this sheet. */
function setOwnerEmail() {
  var email = Session.getEffectiveUser().getEmail();
  PropertiesService.getScriptProperties().setProperty('OWNER_EMAIL', email);
  Logger.log('OWNER_EMAIL set to ' + email);
  return email;
}

/** Sign every device out. */
function revokeAllSessions() {
  PropertiesService.getScriptProperties().deleteProperty('SESSIONS');
  Logger.log('All sessions revoked.');
}

/**
 * Public, unauthenticated read.
 *
 *   ?round=<id>   one round plus its players, read-only
 *   (no params)   a health check
 *
 * No secret is required. The round id is the capability — the same model as a
 * "anyone with the link" document. Nothing here can write, and there is no way
 * to list rounds, so a link leaks exactly one scorecard and nothing else.
 */
function doGet(e) {
  try {
    var roundId = e && e.parameter && e.parameter.round;
    if (!roundId) {
      return json_({ ok: true, data: { service: 'golf-dash', version: 3, status: 'up' } });
    }
    return json_({ ok: true, data: publicRound_(roundId) });
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  }
}

/** The subset of a round that is safe to hand to anyone holding the link. */
function publicRound_(roundId) {
  var round = findRow_(TAB.rounds, 'id', roundId);
  if (!round) throw new Error('Round not found');

  var players = readTable_(TAB.rplayers)
    .filter(function (r) { return String(r.round_id) === String(roundId); })
    .map(unpackPlayer_)
    .sort(function (a, b) { return a.position - b.position; });

  // Strip anything that is not needed to render a scorecard
  players.forEach(function (p) { delete p.player_id; });

  return { round: round, players: players, readOnly: true };
}

function route_(action, p, actor) {
  switch (action) {
    case 'bootstrap':    return bootstrap_(actor);
    case 'getRound':     return getRound_(p.roundId, actor);
    case 'saveRound':    return saveRound_(p, actor);
    case 'deleteRound':  return deleteRound_(p.roundId, actor);
    case 'whoami':       return whoami_(actor);
    case 'updateMyName': return updateMyName_(p, actor);
    case 'joinableRounds': return joinableRounds_(p, actor);
    case 'eventRounds':  return eventRounds_(p.eventId, actor);
    case 'generateSummary': return generateSummary_(p, actor);
    case 'setTeams':     return setTeams_(p, actor);
    case 'usage':        return usage_(actor);
    case 'saveCourse':   return saveCourse_(p, actor);
    case 'deleteCourse': return adminOnly_(actor, 'delete courses'),
                                deleteCourse_(p.name);
    case 'saveTee':      return saveTee_(p);
    case 'deleteTee':    return adminOnly_(actor, 'delete tees'),
                                deleteTee_(p.courseName, p.tee);
    case 'savePlayer':   return savePlayer_(p);
    case 'setSetting':   return adminOnly_(actor, 'change settings'),
                                setSetting_(p.key, p.value);
    // All of these read or refresh the owner's own NGAP account. A member
    // asking for them would get Justin's handicap history, or trigger a sync
    // against his credentials.
    case 'ngapIndex':    return adminOnly_(actor, 'sync from NGAP'),
                                ngapSyncIndex_();
    case 'ngapScores':   return adminOnly_(actor, 'sync from NGAP'),
                                ngapSyncScores_(p);
    case 'ngapCompare':  return adminOnly_(actor, 'compare with NGAP'),
                                ngapCompare_();
    case 'trends':       return adminOnly_(actor, 'see the NGAP record'),
                                trends_();
    case 'ghost':        return ghostRound_(p);
    case 'ngapTrend':    return ngapTrend_(p);
    default: throw new Error('Unknown action: ' + action);
  }
}

// ── Ownership ──────────────────────────────────────────────────────────────

/**
 * Who owns a round.
 *
 * A blank owner means the round predates accounts, so it belongs to the owner
 * of the sheet. Without this every existing round would become uneditable the
 * moment this version deploys.
 */
function roundOwner_(round) {
  var o = String((round && round.owner_email) || '').toLowerCase();
  return o || ownerEmail_();
}

function canWriteRound_(round, actor) {
  if (isAdmin_(actor)) return true;                 // admin edits anything
  if (!round) return true;                          // creating a new one
  return roundOwner_(round) === String(actor.email).toLowerCase();
}

function assertCanWrite_(round, actor) {
  if (!canWriteRound_(round, actor)) {
    throw new Error('This round belongs to someone else. ' +
                    'You can view it, but only its owner can change it.');
  }
}

// ── Audit ──────────────────────────────────────────────────────────────────

var AUDIT_SKIP = { bootstrap: 1, trends: 1, getRound: 1, whoami: 1, usage: 1 };

/**
 * Record the writes. Reads are skipped on purpose — logging every poll would
 * add a sheet write to each one and bury the rows that matter.
 */
function audit_(actor, action, payload, ms, outcome, detail) {
  if (AUDIT_SKIP[action]) return;
  try {
    var roundId = '';
    if (payload) {
      roundId = payload.roundId ||
                (payload.round && payload.round.id) || '';
    }
    ensureTab_('Audit');
    appendRows_('Audit', [{
      at: new Date().toISOString(),
      email: actor ? actor.email : '',
      action: action,
      round_id: roundId,
      ms: ms,
      outcome: outcome,
      detail: String(detail || '').slice(0, 300)
    }]);
  } catch (e) {
    // Never let logging break the request it is describing
    Logger.log('audit failed: ' + e);
  }
}

/**
 * Health numbers for the admin panel.
 *
 * These are the figures worth watching to know when Sheets has stopped being
 * the right backend: slow saves and lock contention show up here long before
 * any Apps Script quota does.
 */
function usage_(actor) {
  if (!isAdmin_(actor)) throw new Error('Admins only');

  var rows = readTable_('Audit');
  var since = Date.now() - 30 * 24 * 3600 * 1000;
  var recent = rows.filter(function (r) {
    var t = Date.parse(r.at);
    return t && t >= since;
  });

  var saves = recent.filter(function (r) { return r.action === 'saveRound'; })
                    .map(function (r) { return Number(r.ms) || 0; })
                    .sort(function (a, b) { return a - b; });

  var byUser = {};
  recent.forEach(function (r) {
    var k = r.email || 'unknown';
    if (!byUser[k]) byUser[k] = { email: k, writes: 0, errors: 0, last: '' };
    byUser[k].writes++;
    if (r.outcome === 'error') byUser[k].errors++;
    if (String(r.at) > byUser[k].last) byUser[k].last = String(r.at);
  });

  var users = readTable_('Users');

  return {
    days: 30,
    writes: recent.length,
    errors: recent.filter(function (r) { return r.outcome === 'error'; }).length,
    lockTimeouts: recent.filter(function (r) {
      return /lock/i.test(String(r.detail));
    }).length,
    saveP50: saves.length ? saves[Math.floor(saves.length * 0.5)] : null,
    saveP95: saves.length ? saves[Math.floor(saves.length * 0.95)] : null,
    playerRows: readTable_(TAB.rplayers).length,
    roundRows: readTable_(TAB.rounds).length,
    accounts: {
      approved: users.filter(function (u) { return u.status === 'approved'; }).length,
      pending:  users.filter(function (u) { return u.status === 'pending'; }).length,
      blocked:  users.filter(function (u) { return u.status === 'blocked'; }).length
    },
    pendingUsers: users.filter(function (u) { return u.status === 'pending'; })
                       .map(function (u) { return { email: u.email, name: u.name }; }),
    byUser: Object.keys(byUser).map(function (k) { return byUser[k]; })
                  .sort(function (a, b) { return b.writes - a.writes; })
  };
}

/**
 * Rounds this player could join as a second flight: any active round on the
 * same course, the same day.
 *
 * VERIFY: joinable-fmtdate
 *
 * Two things here were wrong and both made the list come back empty.
 *
 * 1. The date was compared with String(r.date).slice(0, 10). readTable_ reads
 *    cells with getValues() and does not coerce, so a date-formatted cell
 *    arrives as a JavaScript Date, and String(aDate) is
 *    "Sun Oct 25 2026 00:00:00 GMT+0800 (…)" — whose first ten characters are
 *    "Sun Oct 25". That can never equal the "2026-10-25" the client sends, so
 *    every candidate round was rejected on the date. fmtDate_ already existed
 *    for exactly this and handles Date objects, ISO strings and m/d/yyyy.
 *
 * 2. Rounds you own were excluded. The reasoning was that you are looking for
 *    someone else's flight — but it also made the feature impossible to test
 *    from a single account, and it broke the real case where one person sets
 *    up both flights and then hands a phone to the other group. Own rounds are
 *    now listed and the caller labels whose flight each one is. The round being
 *    created does not exist yet, so it cannot match itself.
 *
 * Returns only what the picker needs to describe the round — never its scores.
 */
function joinableRounds_(p, actor) {
  var course = String((p && p.courseName) || '').trim().toLowerCase();
  var date   = fmtDate_((p && p.date) || '');
  var me     = String(actor.email).toLowerCase();

  var players = readTable_(TAB.rplayers);
  var byRound = {};
  players.forEach(function (pl) {
    var k = String(pl.round_id);
    if (!byRound[k]) byRound[k] = [];
    byRound[k].push(String(pl.name));
  });

  return readTable_(TAB.rounds).filter(function (r) {
    if (String(r.status) !== 'active') return false;
    // Trimmed and case-folded: the name is the primary key and comes from the
    // same Courses table on both sides, so the only realistic mismatch is
    // stray whitespace or capitalisation in the sheet.
    if (course && String(r.course_name).trim().toLowerCase() !== course) return false;
    if (date && fmtDate_(r.date) !== date) return false;
    return true;
  }).map(function (r) {
    return {
      id: r.id,
      event_id: String(r.event_id || ''),
      course_name: r.course_name,
      // Normalised here rather than handed over as a Date: serialising a Date
      // gives a UTC-midnight timestamp, which reads as the previous day once
      // it is parsed again in Manila or Tokyo.
      date: fmtDate_(r.date),
      holes: Number(r.holes) || 18,
      game_type: r.game_type,
      game_options: r.game_options,
      pars: r.pars,
      hole_handicaps: r.hole_handicaps,
      owner_email: roundOwner_(r),
      // Lets the picker say "your flight" instead of showing your own round
      // as though it belonged to a stranger.
      is_mine: roundOwner_(r) === me,
      players: byRound[String(r.id)] || [],
      updated_at: r.updated_at || ''
    };
  });
}

/**
 * Every flight in one event, with scores, for the combined leaderboard.
 *
 * Readable by anyone signed in who has the event id: you only get one by
 * being in the game, and the same scores are already visible on each flight's
 * share link.
 */
function eventRounds_(eventId, actor) {
  var ev = String(eventId || '').trim();
  if (!ev) throw new Error('eventId required');

  var rounds = readTable_(TAB.rounds).filter(function (r) {
    return String(r.event_id || '') === ev;
  });
  if (!rounds.length) return { eventId: ev, rounds: [] };

  var wanted = {};
  rounds.forEach(function (r) { wanted[String(r.id)] = 1; });

  var byRound = {};
  readTable_(TAB.rplayers).forEach(function (row) {
    if (!wanted[String(row.round_id)]) return;
    var k = String(row.round_id);
    if (!byRound[k]) byRound[k] = [];
    byRound[k].push(unpackPlayer_(row));
  });

  return {
    eventId: ev,
    rounds: rounds.map(function (r) {
      r.owner_email = roundOwner_(r);
      return {
        round: r,
        players: (byRound[String(r.id)] || [])
          .sort(function (a, b) { return a.position - b.position; })
      };
    })
  };
}

function whoami_(actor) {
  var u = findUser_(actor.email) || {};
  return {
    email: actor.email,
    name: u.name || actor.name || '',
    // The stored name wins: it is the one the player chose for themselves,
    // and at first sign-in it is the Google name anyway, so nothing is lost.
    firstName: String(u.name || '').split(' ')[0] || actor.firstName || '',
    role: actor.role || 'member',
    playerId: u.player_id || ''
  };
}

// ── Actions ────────────────────────────────────────────────────────────────

/** Everything the app needs on cold start, in one round trip. */
function bootstrap_(actor) {
  var courses = readTable_(TAB.courses).filter(function (c) { return c.course_name; });
  var tees    = readTable_(TAB.tees).filter(function (t) { return t.course_name && t.tee; });

  // Nest tees under their course so the client never has to join them
  var byCourse = {};
  tees.forEach(function (t) {
    var k = String(t.course_name);
    if (!byCourse[k]) byCourse[k] = [];
    byCourse[k].push({
      tee: String(t.tee),
      course_rating: Number(t.course_rating) || 72,
      slope_rating: Number(t.slope_rating) || 113,
      par: Number(t.par) || 72,
      yardage: t.yardage === '' ? null : Number(t.yardage)
    });
  });
  Object.keys(byCourse).forEach(function (k) {
    byCourse[k].sort(function (a, b) {
      var ia = TEE_ORDER.indexOf(a.tee), ib = TEE_ORDER.indexOf(b.tee);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
  });

  courses.forEach(function (c) { c.tees = byCourse[String(c.course_name)] || []; });

  return {
    courses: courses,
    players: readTable_(TAB.players)
      .filter(function (p) { return p.player_id; })
      .map(function (p) { p.default_tee = p.default_tee || ''; return p; })
      .sort(function (a, b) { return String(b.last_played).localeCompare(String(a.last_played)); }),
    // Courses, tees and the roster stay shared — they are reference data.
    // Rounds are not: you see your own, and an admin sees everything.
    rounds: readTable_(TAB.rounds).filter(function (r) {
      return isAdmin_(actor) || roundOwner_(r) === String(actor.email).toLowerCase();
    }),
    me: whoami_(actor),
    // Settings hold the owner's own figures — WHS index, last NGAP sync.
    // Sending them to everyone put Justin's index on Frank's dashboard.
    // Members get only the keys that are genuinely app-wide.
    settings: readTable_(TAB.settings).reduce(function (acc, r) {
      if (!r.key) return acc;
      if (isAdmin_(actor) || SHARED_SETTINGS[r.key]) acc[r.key] = r.value;
      return acc;
    }, {})
  };
}

function getRound_(roundId, actor) {
  if (!roundId) throw new Error('roundId required');
  var round = findRow_(TAB.rounds, 'id', roundId);
  if (!round) throw new Error('Round not found: ' + roundId);
  // Someone else's round is still readable through the public share link,
  // which does not come through here — this path is the signed-in app.
  round.owner_email = roundOwner_(round);
  round.can_edit = canWriteRound_(round, actor);
  var players = readTable_(TAB.rplayers)
    .filter(function (r) { return String(r.round_id) === String(roundId); })
    .map(unpackPlayer_)
    .sort(function (a, b) { return a.position - b.position; });
  return { round: round, players: players };
}

/**
 * Full upsert of a round and its players. Idempotent — the client owns the IDs
 * and can safely replay this after a failed sync.
 */
function saveRound_(p, actor) {
  if (!p.round || !p.round.id) throw new Error('round.id required');
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var round = p.round;

    // One round, one writer. Two flights means two rounds, each owned by
    // whoever started it — which is what keeps concurrent pushes from
    // overwriting each other, since no two people ever hold the same round.
    var existing = findRow_(TAB.rounds, 'id', round.id);
    assertCanWrite_(existing, actor);
    round.owner_email = existing ? roundOwner_(existing)
                                 : String(actor.email).toLowerCase();

    // A flight belongs to an event; two flights sharing one event_id are one
    // game played in two groups. Preserve it across saves — losing it would
    // orphan a flight from its leaderboard mid-round.
    round.event_id = String(round.event_id || (existing && existing.event_id) || '');
    round.updated_at = new Date().toISOString();
    upsertRow_(TAB.rounds, 'id', round.id, round);

    deleteRows_(TAB.rplayers, 'round_id', round.id);
    appendRows_(TAB.rplayers, (p.players || []).map(function (pl) {
      return packPlayer_(pl, round.id);
    }));

    if (p.complete) {
      touchRoster_(p.players || [], round.date);
      appendLogRow_(round, p.players || []);
    }
    return { id: round.id, updated_at: round.updated_at };
  } finally { lock.releaseLock(); }
}

function deleteRound_(roundId, actor) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    assertCanWrite_(findRow_(TAB.rounds, 'id', roundId), actor);
    deleteRows_(TAB.rplayers, 'round_id', roundId);
    deleteRows_(TAB.rounds, 'id', roundId);
    return { deleted: roundId };
  } finally { lock.releaseLock(); }
}

/**
 * Save a course, renaming it in place when asked.
 *
 * The course name is this sheet's primary key — Tees match on it, and every
 * App_Rounds row stores it as a string. So a plain upsert under a new name
 * appended a second course, left the old one behind, duplicated the tees and
 * stranded the history against the orphan.
 *
 * `rename_from` makes the intent explicit: given it, this renames the existing
 * row and cascades to the tees and the rounds. Without it the save is a plain
 * create-or-update, which is what "save as a new course" wants.
 */
function saveCourse_(c, actor) {
  if (!c.course_name) throw new Error('course_name required');
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var name = String(c.course_name).trim();
    var from = String(c.rename_from || '').trim();
    var renaming = from && from !== name;

    // Anyone approved may add a course — waiting on an admin while standing on
    // a new first tee is the wrong trade. Changing one that already exists is
    // another matter: a rename now rewrites the course name on everybody's
    // round history, so that stays with the admin.
    var touchingExisting = findRow_(TAB.courses, 'course_name', from || name);
    if (touchingExisting && !isAdmin_(actor)) {
      throw new Error('"' + (from || name) + '" already exists and only Justin ' +
                      'can change it. Save it as a new course instead.');
    }

    if (renaming) {
      if (!findRow_(TAB.courses, 'course_name', from)) {
        throw new Error('Cannot rename "' + from + '": no such course.');
      }
      if (findRow_(TAB.courses, 'course_name', name)) {
        throw new Error('A course called "' + name + '" already exists. ' +
                        'Pick another name, or edit that one instead.');
      }
      renameCourseEverywhere_(from, name);
    }

    var existing = findRow_(TAB.courses, 'course_name', name);
    upsertRow_(TAB.courses, 'course_name', name, {
      course_name: name,
      // Keep whatever the sheet already had when the client sends nothing
      country: c.country != null ? String(c.country).toUpperCase()
                                 : ((existing && existing.country) || ''),
      holes: c.holes || 18,
      pars: c.pars || '[]', hole_handicaps: c.hole_handicaps || '[]',
      notes: c.notes || (existing && existing.notes) || ''
    });

    // Tees the client sent are the full set for this course: anything it left
    // out was deleted in the editor, so drop the leftovers rather than letting
    // a removed tee linger forever.
    var keep = {};
    (c.tees || []).forEach(function (t) {
      if (!t || !t.tee) return;
      keep[String(t.tee)] = 1;
      saveTee_({ course_name: name, tee: t.tee, course_rating: t.course_rating,
                 slope_rating: t.slope_rating, par: t.par, yardage: t.yardage });
    });
    if (c.tees && c.tees.length) pruneTees_(name, keep);

    return c;
  } finally { lock.releaseLock(); }
}

/** Carry a course rename across the tees and the round history. */
function renameCourseEverywhere_(from, to) {
  rewriteColumn_(TAB.courses,  'course_name', from, to);
  rewriteColumn_(TAB.tees,     'course_name', from, to);
  rewriteColumn_(TAB.rounds,   'course_name', from, to);
}

/** Set every cell in `col` equal to `from` to `to`, one tab. */
function rewriteColumn_(tab, col, from, to) {
  var sh = sheet_(tab);
  var hRow = headerRow_(tab);
  var idx = headers_(tab).indexOf(col);
  if (idx < 0) return 0;

  var rows = readTable_(tab);
  var changed = 0;
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][col]) === String(from)) {
      sh.getRange(hRow + 1 + i, idx + 1).setValue(to);
      changed++;
    }
  }
  return changed;
}

/** Remove tees of a course that are no longer in the editor's list. */
function pruneTees_(courseName, keep) {
  var sh = sheet_(TAB.tees);
  var hRow = headerRow_(TAB.tees);
  var rows = readTable_(TAB.tees);
  for (var i = rows.length - 1; i >= 0; i--) {
    if (String(rows[i].course_name) === String(courseName) &&
        !keep[String(rows[i].tee)]) {
      sh.deleteRow(hRow + 1 + i);
    }
  }
}

/** Tees are keyed on course_name + tee, so we match on the pair. */
function saveTee_(t) {
  if (!t.course_name || !t.tee) throw new Error('course_name and tee required');
  var sh = sheet_(TAB.tees);
  var hRow = headerRow_(TAB.tees);
  var rows = readTable_(TAB.tees);
  var row = objToRow_(TAB.tees, {
    course_name: t.course_name, tee: t.tee,
    course_rating: t.course_rating, slope_rating: t.slope_rating,
    par: t.par, yardage: t.yardage == null ? '' : t.yardage, notes: t.notes || ''
  });

  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].course_name) === String(t.course_name) &&
        String(rows[i].tee) === String(t.tee)) {
      sh.getRange(hRow + 1 + i, 1, 1, row.length).setValues([row]);
      return t;
    }
  }
  sh.getRange(nextFreeRow_(sh, TAB.tees), 1, 1, row.length).setValues([row]);
  return t;
}

/** Delete a course and every tee belonging to it. */
function deleteCourse_(courseName) {
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var sh = sheet_(TAB.tees);
    var hRow = headerRow_(TAB.tees);
    var rows = readTable_(TAB.tees);
    for (var i = rows.length - 1; i >= 0; i--) {
      if (String(rows[i].course_name) === String(courseName)) sh.deleteRow(hRow + 1 + i);
    }
    deleteRows_(TAB.courses, 'course_name', courseName);
    return { deleted: courseName };
  } finally { lock.releaseLock(); }
}

function deleteTee_(courseName, tee) {
  var sh = sheet_(TAB.tees);
  var hRow = headerRow_(TAB.tees);
  var rows = readTable_(TAB.tees);
  for (var i = rows.length - 1; i >= 0; i--) {
    if (String(rows[i].course_name) === String(courseName) &&
        String(rows[i].tee) === String(tee)) sh.deleteRow(hRow + 1 + i);
  }
  return { deleted: courseName + ' / ' + tee };
}

/** player_id is derived from the name, so the same person is one row forever. */
function playerId_(first, last) {
  return (String(first) + '-' + String(last))
    .toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function savePlayer_(p) {
  var first = String(p.first_name || '').trim();
  var last = String(p.last_name || '').trim();
  if (!first) throw new Error('first_name required');

  var id = p.player_id || playerId_(first, last);
  var existing = findRow_(TAB.players, 'player_id', id) || {};

  var row = {
    player_id: id, first_name: first, last_name: last,
    ngap_number: p.ngap_number != null ? p.ngap_number : (existing.ngap_number || ''),
    handicap_index: p.handicap_index != null ? p.handicap_index : (existing.handicap_index || ''),
    default_tee: p.default_tee != null ? p.default_tee : (existing.default_tee || ''),
    hi_updated: p.handicap_index != null ? new Date().toISOString().slice(0, 10)
                                         : (existing.hi_updated || ''),
    last_played: existing.last_played || '',
    notes: p.notes != null ? p.notes : (existing.notes || '')
  };
  upsertRow_(TAB.players, 'player_id', id, row);
  return row;
}

/** After a completed round, record each player's index and last-played date. */
function touchRoster_(players, date) {
  players.forEach(function (pl) {
    if (!pl.name) return;
    var parts = String(pl.name).trim().split(/\s+/);
    var first = parts.shift();
    var last = parts.join(' ');
    var id = pl.player_id || playerId_(first, last);
    var existing = findRow_(TAB.players, 'player_id', id) || {};
    upsertRow_(TAB.players, 'player_id', id, {
      player_id: id, first_name: first, last_name: last,
      ngap_number: existing.ngap_number || '',
      handicap_index: pl.handicap_index != null ? pl.handicap_index : (existing.handicap_index || ''),
      // Remember the tee they actually played, so next round pre-fills it
      default_tee: pl.tee || existing.default_tee || '',
      hi_updated: pl.handicap_index != null ? new Date().toISOString().slice(0, 10)
                                            : (existing.hi_updated || ''),
      last_played: date || new Date().toISOString().slice(0, 10),
      notes: existing.notes || ''
    });
  });
}

function setSetting_(key, value) {
  if (!key) throw new Error('key required');
  upsertRow_(TAB.settings, 'key', key, { key: key, value: value });
  return { key: key, value: value };
}

// ── The human-readable log ─────────────────────────────────────────────────

/**
 * First free row on a tab whose later rows may contain ARRAYFORMULA output.
 * getLastRow() would land us below those blanks, leaving a gap.
 */
function nextLogRow_(sh) {
  var hRow = headerRow_(TAB.log);
  var dates = sh.getRange(hRow + 1, 1, sh.getMaxRows() - hRow, 1).getValues();
  for (var i = dates.length - 1; i >= 0; i--) {
    if (String(dates[i][0]).trim() !== '') return hRow + 2 + i;
  }
  return hRow + 1;
}

function nextFreeRow_(sh, name) {
  var hRow = headerRow_(name);
  var col = sh.getRange(hRow + 1, 1, Math.max(sh.getMaxRows() - hRow, 1), 1).getValues();
  for (var i = col.length - 1; i >= 0; i--) {
    if (String(col[i][0]).trim() !== '') return hRow + 2 + i;
  }
  return hRow + 1;
}

/** WHS Adjusted Gross Score — each hole capped at net double bogey. */
function adjustedGross_(player, pars, holeIdx, n) {
  if (!pars.length || !holeIdx.length) return '';
  var chcp = Number(player.course_handicap) || 0;
  var total = 0;
  for (var i = 0; i < n; i++) {
    var s = Number(player.strokes && player.strokes[i]);
    if (!s) return '';
    var par = Number(pars[i]) || 4;
    total += Math.min(s, par + 2 + strokesOnHole_(chcp, Number(holeIdx[i]) || (i + 1), n));
  }
  return total;
}

function strokesOnHole_(courseHandicap, holeIndex, totalHoles) {
  if (courseHandicap <= 0 || !holeIndex) return 0;
  var scale = totalHoles === 9 ? 9 : 18;
  return Math.floor(courseHandicap / scale) +
         (holeIndex <= (courseHandicap % scale) ? 1 : 0);
}

function prettyGame_(g) {
  var m = {
    best_ball: 'Best Ball', best_ball_pairs: 'Best Ball Pairs',
    high_low: 'High-Low', high_low_pairs: 'High-Low Pairs',
    match_play: 'Match Play', match_play_indiv: 'Match Play',
    niners: 'Niners', twelves: 'Twelves', skins: 'Skins',
    stableford: 'Stableford', nassau: 'Nassau'
  };
  return m[g] || g || '';
}

// ── Player row packing ─────────────────────────────────────────────────────

function packPlayer_(pl, roundId) {
  var o = {
    id: pl.id, round_id: roundId, player_id: pl.player_id || '',
    name: pl.name, tee: pl.tee || '',
    course_rating: pl.course_rating != null ? pl.course_rating : '',
    slope_rating: pl.slope_rating != null ? pl.slope_rating : '',
    par: pl.par != null ? pl.par : '',
    handicap_index: pl.handicap_index != null ? pl.handicap_index : '',
    course_handicap: pl.course_handicap != null ? pl.course_handicap : 0,
    position: pl.position,
    // Blank means "in" — every round recorded before this column existed
    in_game: pl.in_game === 0 || pl.in_game === false ? 0 : 1
  };
  for (var i = 0; i < 18; i++) {
    o['h' + (i + 1)] = (pl.strokes && pl.strokes[i] != null) ? pl.strokes[i] : '';
    o['p' + (i + 1)] = (pl.putts && pl.putts[i] != null) ? pl.putts[i] : '';
    o['x' + (i + 1)] = (pl.penalties && pl.penalties[i] != null) ? pl.penalties[i] : '';
    o['f' + (i + 1)] = (pl.fairways && pl.fairways[i]) ? pl.fairways[i] : '';
    o['m' + (i + 1)] = (pl.mishits && pl.mishits[i] != null) ? (pl.mishits[i] ? 1 : 0) : '';
    o['t' + (i + 1)] = (pl.tee_misses && pl.tee_misses[i]) ? pl.tee_misses[i] : '';
  }
  return o;
}

function unpackPlayer_(row) {
  var strokes = [], putts = [], penalties = [], fairways = [], mishits = [];
  var teeMisses = [];
  for (var i = 1; i <= 18; i++) {
    var s = row['h' + i], p = row['p' + i];
    var x = row['x' + i], f = row['f' + i], m = row['m' + i], t = row['t' + i];
    strokes.push(s === '' || s == null ? null : Number(s));
    putts.push(p === '' || p == null ? null : Number(p));
    // Blank stays null: these columns did not exist on older rounds, and a
    // zero there would read as "no penalties" rather than "not recorded"
    penalties.push(x === '' || x == null ? null : Number(x));
    fairways.push(f === '' || f == null ? null : String(f));
    mishits.push(m === '' || m == null ? null : (Number(m) ? 1 : 0));
    teeMisses.push(t === '' || t == null ? null : String(t));
  }
  return {
    id: row.id, round_id: row.round_id, player_id: row.player_id || '',
    name: row.name, tee: row.tee || '',
    course_rating: row.course_rating === '' ? null : Number(row.course_rating),
    slope_rating: row.slope_rating === '' ? null : Number(row.slope_rating),
    par: row.par === '' ? null : Number(row.par),
    handicap_index: row.handicap_index === '' ? null : Number(row.handicap_index),
    course_handicap: Number(row.course_handicap) || 0,
    position: Number(row.position) || 1,
    in_game: (row.in_game === 0 || row.in_game === '0') ? 0 : 1,
    strokes: strokes, putts: putts,
    penalties: penalties, fairways: fairways, mishits: mishits,
    tee_misses: teeMisses
  };
}

// ── Sheet helpers ──────────────────────────────────────────────────────────

function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }

function sheet_(name) {
  var sh = ss_().getSheetByName(name);
  if (!sh) throw new Error('Missing tab: ' + name + ' — run migrateToV2() once.');
  return sh;
}

function headerRow_(n) { return HEADER_ROW[n] || 1; }

function headers_(name) {
  var sh = sheet_(name), r = headerRow_(name);
  return sh.getRange(r, 1, 1, sh.getLastColumn()).getValues()[0]
           .map(function (h) { return String(h).trim(); });
}

function readTable_(name) {
  var sh = sheet_(name), hRow = headerRow_(name), last = sh.getLastRow();
  if (last <= hRow) return [];
  var hdr = headers_(name);
  return sh.getRange(hRow + 1, 1, last - hRow, hdr.length).getValues()
    .reduce(function (acc, row) {
      if (row.join('') === '') return acc;
      var o = {};
      for (var j = 0; j < hdr.length; j++) if (hdr[j]) o[hdr[j]] = row[j];
      acc.push(o);
      return acc;
    }, []);
}

function findRow_(name, keyCol, keyVal) {
  var rows = readTable_(name);
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i][keyCol]) === String(keyVal)) return rows[i];
  }
  return null;
}

function rowIndex_(name, keyCol, keyVal) {
  var sh = sheet_(name), hRow = headerRow_(name), last = sh.getLastRow();
  if (last <= hRow) return -1;
  var col = headers_(name).indexOf(keyCol) + 1;
  if (col === 0) throw new Error('No column "' + keyCol + '" in ' + name);
  var vals = sh.getRange(hRow + 1, col, last - hRow, 1).getValues();
  for (var i = 0; i < vals.length; i++) {
    if (String(vals[i][0]) === String(keyVal)) return hRow + 1 + i;
  }
  return -1;
}

function objToRow_(name, obj) {
  return headers_(name).map(function (h) {
    return (obj[h] === undefined || obj[h] === null) ? '' : obj[h];
  });
}

function upsertRow_(name, keyCol, keyVal, obj) {
  var sh = sheet_(name), row = objToRow_(name, obj);
  var at = rowIndex_(name, keyCol, keyVal);
  if (at > 0) sh.getRange(at, 1, 1, row.length).setValues([row]);
  else sh.getRange(nextFreeRow_(sh, name), 1, 1, row.length).setValues([row]);
}

function appendRows_(name, objs) {
  if (!objs.length) return;
  var sh = sheet_(name);
  var rows = objs.map(function (o) { return objToRow_(name, o); });
  sh.getRange(nextFreeRow_(sh, name), 1, rows.length, rows[0].length).setValues(rows);
}

function deleteRows_(name, keyCol, keyVal) {
  var sh = sheet_(name), hRow = headerRow_(name), last = sh.getLastRow();
  if (last <= hRow) return;
  var col = headers_(name).indexOf(keyCol) + 1;
  if (col === 0) return;
  var vals = sh.getRange(hRow + 1, col, last - hRow, 1).getValues();
  for (var i = vals.length - 1; i >= 0; i--) {
    if (String(vals[i][0]) === String(keyVal)) sh.deleteRow(hRow + 1 + i);
  }
}

function safeJson_(v, fb) { try { return JSON.parse(v); } catch (e) { return fb; } }

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o))
    .setMimeType(ContentService.MimeType.JSON);
}

// ── Migration and setup ────────────────────────────────────────────────────

/**
 * Run once from the editor. Non-destructive and safe to re-run:
 *   · creates any missing tabs
 *   · splits existing "Course - Tee" rows into Courses + Tees
 *   · adds the Tee column to the Rounds log
 *   · installs the Rounds-tab formulas so appended rows compute themselves
 */
function migrateToV2() {
  var ss = ss_();
  var report = [];

  // 1. Snapshot the old Courses tab before we reshape it
  var old = [];
  var oldSheet = ss.getSheetByName('Courses');
  if (oldSheet) {
    var hdr = oldSheet.getRange(4, 1, 1, oldSheet.getLastColumn()).getValues()[0]
      .map(function (h) { return String(h).trim(); });
    if (hdr.indexOf('name') >= 0 && oldSheet.getLastRow() > 4) {
      oldSheet.getRange(5, 1, oldSheet.getLastRow() - 4, hdr.length).getValues()
        .forEach(function (r) {
          if (String(r[0]).trim() === '') return;
          var o = {};
          for (var j = 0; j < hdr.length; j++) if (hdr[j]) o[hdr[j]] = r[j];
          old.push(o);
        });
      oldSheet.setName('Courses_v1_backup');
      report.push('Backed up ' + old.length + ' old course rows to Courses_v1_backup');
    }
  }

  // 2. Create every tab with the v2 headers
  ['Courses', 'Tees', 'Players', 'App_Rounds', 'App_Players', 'Settings',
   'Users', 'Audit']
    .forEach(function (name) {
      var sh = ss.getSheetByName(name) || ss.insertSheet(name);
      var hRow = headerRow_(name);
      if (hRow > 1) {
        sh.getRange(1, 1, 1, 1).setValue(name).setFontSize(14)
          .setFontWeight('bold').setFontColor('#1d5c3a');
      }
      var h = HEADERS[name];
      // Only lay down the header row on an empty tab. Rewriting it over
      // existing rows re-labels columns without moving the data under them,
      // which is how the Courses tab ended up reading hole handicaps as pars.
      if (sh.getLastRow() <= hRow) {
        sh.getRange(hRow, 1, 1, h.length).setValues([h])
          .setFontWeight('bold').setBackground('#1d5c3a').setFontColor('#ffffff');
        report.push('Tab created: ' + name);
      } else {
        var added = ensureColumns_(name);
        report.push('Tab ready: ' + name +
                    (added.length ? ' (+' + added.join(', ') + ')' : ''));
      }
      sh.setFrozenRows(hRow);
    });

  // 3. Split "Wack Wack East - Blue" into a course row and a tee row
  old.forEach(function (c) {
    var full = String(c.name).trim();
    var m = full.match(/^(.*?)\s*[-–]\s*([A-Za-z]+)$/);
    var courseName = m ? m[1].trim() : full;
    var tee = m && TEE_ORDER.indexOf(cap_(m[2])) >= 0 ? cap_(m[2]) : 'Blue';

    upsertRow_('Courses', 'course_name', courseName, {
      course_name: courseName, holes: c.holes || 18,
      pars: c.pars || '[]', hole_handicaps: c.hole_handicaps || '[]',
      notes: 'Migrated from "' + full + '"'
    });
    saveTee_({
      course_name: courseName, tee: tee,
      course_rating: c.course_rating, slope_rating: c.slope_rating,
      par: c.par, yardage: ''
    });
    report.push('Migrated: ' + full + '  →  ' + courseName + ' / ' + tee);
  });

  // 4. Rounds log: add Tee, then install the formulas
  ensureLogTeeColumn_();
  installLogFormulas_();
  report.push('Rounds log formulas installed');

  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SHARED_SECRET')) {
    props.setProperty('SHARED_SECRET', Utilities.getUuid() + Utilities.getUuid());
    report.push('SHARED_SECRET generated: ' + props.getProperty('SHARED_SECRET'));
  }

  Logger.log(report.join('\n'));
  return report;
}

function cap_(s) {
  return String(s).charAt(0).toUpperCase() + String(s).slice(1).toLowerCase();
}

/** Insert a Tee column after Course on the Rounds log, if absent. */
function ensureLogTeeColumn_() {
  var sh = sheet_(TAB.log);
  var hdr = headers_(TAB.log);
  if (hdr.indexOf('Tee') >= 0) return;
  var courseAt = hdr.indexOf('Course');
  if (courseAt < 0) throw new Error('Rounds tab has no Course column');
  sh.insertColumnAfter(courseAt + 1);
  sh.getRange(headerRow_(TAB.log), courseAt + 2).setValue('Tee')
    .setFontWeight('bold').setBackground('#1d5c3a').setFontColor('#ffffff');
  sh.setColumnWidth(courseAt + 2, 70);
}

/**
 * Install ARRAYFORMULAs in the header cells of every computed column, so rows
 * appended by the app compute themselves.
 *
 * Uses VLOOKUP against a virtual {course|tee, value} array rather than
 * INDEX/MATCH: INDEX does not array-expand in Google Sheets, so the earlier
 * version silently returned blank for every row.
 */
function installLogFormulas_() {
  var sh = sheet_(TAB.log);
  var hRow = headerRow_(TAB.log);
  var hdr = headers_(TAB.log);

  function L(name) {
    var i = hdr.indexOf(name);
    if (i < 0) throw new Error('Rounds tab missing column: ' + name);
    return columnLetter_(i + 1);
  }

  var date = L('Date'), course = L('Course'), tee = L('Tee'), holes = L('Holes');
  var cr = L('Course Rating'), slope = L('Slope'), par = L('Par');
  var hi = L('HI at Play'), chcp = L('Course HCP');
  var gross = L('Gross'), adj = L('Adj. Gross');
  var net = L('Net'), toPar = L('+/- Par');
  var diff = L('Score Diff.'), rec = L('Recency'), last20 = L('In Last 20');

  var r0 = hRow + 1;
  function col(c) { return c + r0 + ':' + c; }

  var lookupKey = col(course) + '&"|"&' + col(tee);

  [cr, slope, par, chcp, net, toPar, diff, rec, last20].forEach(function (c) {
    sh.getRange(c + r0 + ':' + c).clearContent();
  });

  function set(c, title, expr) {
    sh.getRange(c + hRow).setFormula('={"' + title + '"; ARRAYFORMULA(' + expr + ')}');
  }

  /** Tees columns: C = course_rating, D = slope_rating, E = par. */
  function teeLookup(valueCol) {
    return 'IFERROR(IF(' + col(course) + '="","",' +
           'IFERROR(VLOOKUP(' + lookupKey + ',' +
           '{Tees!$A$5:$A&"|"&Tees!$B$5:$B,Tees!$' + valueCol + '$5:$' + valueCol +
           '},2,FALSE),"")),"")';
  }

  set(cr, 'Course Rating', teeLookup('C'));
  set(slope, 'Slope', teeLookup('D'));
  set(par, 'Par', teeLookup('E'));

  set(chcp, 'Course HCP',
    'IFERROR(IF((' + col(hi) + '="")+(' + col(slope) + '="")+(' + col(cr) + '="")+(' +
    col(par) + '=""),"",ROUND(' + col(hi) + '*(' + col(slope) + '/113)+(' +
    col(cr) + '-' + col(par) + '),0)),"")');

  set(net, 'Net',
    'IFERROR(IF((' + col(gross) + '="")+(' + col(chcp) + '=""),"",' +
    col(gross) + '-' + col(chcp) + '),"")');

  set(toPar, '+/- Par',
    'IFERROR(IF((' + col(gross) + '="")+(' + col(par) + '=""),"",' +
    col(gross) + '-' + col(par) + '),"")');

  set(diff, 'Score Diff.',
    'IFERROR(IF((' + col(adj) + '="")+(' + col(slope) + '="")+(' + col(cr) + '="")+(' +
    col(holes) + '<>18),"",ROUND((113/' + col(slope) + ')*(' + col(adj) + '-' +
    col(cr) + '-Handicap!$B$4),1)),"")');

  set(rec, 'Recency',
    'IF(' + col(diff) + '="","",COUNTIFS(' + col(date) + ',">="&' + col(date) + ',' +
    col(diff) + ',"<>"))');

  set(last20, 'In Last 20',
    'IF(' + col(rec) + '="","",IF(' + col(rec) + '<=20,' + col(diff) + ',""))');
}

/** Reinstall the Rounds-tab formulas without re-running the full migration. */
function fixLogFormulas() {
  installLogFormulas_();
  Logger.log('Rounds log formulas reinstalled.');
}

function columnLetter_(n) {
  var s = '';
  while (n > 0) {
    var m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = (n - m - 1) / 26;
  }
  return s;
}

/**
 * ── NGAP WHS sync ──────────────────────────────────────────────────────────
 * Paste at the bottom of Code.gs, replacing the older NGAP block if present.
 *
 * ngapwhs.com is an ASP.NET WebForms site, so logging in means:
 *   1. GET the login page and scrape __VIEWSTATE / __EVENTVALIDATION
 *   2. POST those back with the credentials
 *   3. Keep the session cookies from the response
 *   4. Use those cookies on the JSON API calls
 *
 * The cookies are cached in Script Properties so your password is only used
 * when the session actually expires, not on every sync.
 *
 * SETUP — Project Settings → Script Properties → add:
 *   NGAP_MEMBER_ID   your membership number
 *   NGAP_PASSWORD    your password (use one you use nowhere else)
 *
 * FRAGILITY: 'ctl54' is generated from the login control's position in the
 * page. If NGAP adds a field above it, the prefix shifts and login starts
 * failing silently. ngapFindPrefix_ below detects the current prefix from the
 * page itself rather than hardcoding it, which should survive that.
 */

var NGAP = {
  login:    'https://ngapwhs.com/ngap-login',
  hiApi:    'https://ngapwhs.com/api/Score/GetMemberHandicapIndex',
  scoresApi:'https://ngapwhs.com/api/Score/GetMyScores',
  graphApi: 'https://ngapwhs.com/api/Score/GetHCDiffGraphDataWHSv2'
};

// ── Session handling ───────────────────────────────────────────────────────

function ngapProps_() { return PropertiesService.getScriptProperties(); }

/** Cached cookies, or a fresh login if they're missing or stale. */
function ngapSession_(forceNew) {
  var props = ngapProps_();
  if (!forceNew) {
    var cached = props.getProperty('NGAP_COOKIES');
    var when = props.getProperty('NGAP_COOKIES_AT');
    // The CWApiToken is long-lived. Re-login weekly so the stored password is
    // used rarely; a 401 forces a fresh login anyway.
    if (cached && when && (Date.now() - Number(when)) < 7 * 24 * 3600 * 1000) return cached;
  }
  return ngapLogin_();
}

function ngapLogin_() {
  var props = ngapProps_();
  var member = props.getProperty('NGAP_MEMBER_ID');
  var pass = props.getProperty('NGAP_PASSWORD');
  if (!member || !pass) {
    throw new Error('Set NGAP_MEMBER_ID and NGAP_PASSWORD in Script Properties first');
  }

  // 1 — fetch the login page for its hidden fields
  var page = UrlFetchApp.fetch(NGAP.login, {
    muteHttpExceptions: true, followRedirects: true
  });
  if (page.getResponseCode() !== 200) {
    throw new Error('Could not load the NGAP login page (HTTP ' + page.getResponseCode() + ')');
  }
  var html = page.getContentText();
  var jar = ngapCollectCookies_(page, '');

  var prefix = ngapFindPrefix_(html);

  // The form posts to Template.aspx, not to the page URL we fetched. Read the
  // action out of the page so this survives them moving the endpoint again.
  var action = (html.match(/<form[^>]*action="([^"]*)"/) || [])[1] || NGAP.login;
  action = ngapUnescape_(action);
  var postUrl = action.indexOf('http') === 0
    ? action
    : 'https://ngapwhs.com' + (action.charAt(0) === '/' ? '' : '/') + action;

  var payload = {
    '__VIEWSTATE': ngapField_(html, '__VIEWSTATE'),
    '__VIEWSTATEGENERATOR': ngapField_(html, '__VIEWSTATEGENERATOR'),
    '__EVENTVALIDATION': ngapField_(html, '__EVENTVALIDATION'),
    '__EVENTTARGET': '',
    '__EVENTARGUMENT': '',
    '__SCROLLPOSITIONX': '0',
    '__SCROLLPOSITIONY': '0'
  };
  payload[prefix + '$tbMembershipNumber'] = member;
  payload[prefix + '$tbPassword'] = pass;
  payload[prefix + '$cbRememberMe'] = 'on';
  payload[prefix + '$btnLogin'] = 'Login';

  // 2 — post it, without following the redirect so we can read Set-Cookie
  var res = UrlFetchApp.fetch(postUrl, {
    method: 'post',
    payload: payload,
    headers: {
      'Cookie': jar,
      'Referer': NGAP.login,
      'Origin': 'https://ngapwhs.com',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
                    '(KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36'
    },
    followRedirects: false,
    muteHttpExceptions: true
  });

  var code = res.getResponseCode();
  jar = ngapCollectCookies_(res, jar);

  // A successful WebForms login redirects; a failed one returns the page again
  if (code !== 302 && code !== 200) {
    throw new Error('NGAP login failed (HTTP ' + code + ')');
  }
  if (code === 200 && res.getContentText().indexOf('tbPassword') >= 0) {
    // The login page came back. That usually means bad credentials, but it can
    // also mean a validation message we didn't send a field for — so surface
    // whatever the page says rather than guessing.
    throw new Error('NGAP returned the login page again. ' + ngapWhy_(res.getContentText()));
  }
  if (!jar) throw new Error('NGAP login returned no session cookie');

  // The login cookie alone is not enough: /my-overview issues a CWApiToken JWT
  // on load, and that is what the JSON API actually authenticates against.
  var overview = UrlFetchApp.fetch('https://ngapwhs.com/my-overview', {
    headers: { 'Cookie': jar, 'Referer': NGAP.login },
    muteHttpExceptions: true,
    followRedirects: true
  });
  jar = ngapCollectCookies_(overview, jar);

  if (jar.indexOf('CWApiToken') < 0) {
    throw new Error('Logged in but no CWApiToken was issued — NGAP may have ' +
                    'changed how the session is established');
  }

  ngapProps_().setProperty('NGAP_COOKIES', jar);
  ngapProps_().setProperty('NGAP_COOKIES_AT', String(Date.now()));
  return jar;
}

/**
 * Pull any visible error text out of a returned login page, so the thrown
 * error says what NGAP actually complained about.
 */
function ngapWhy_(html) {
  var patterns = [
    /<span[^>]*id="[^"]*(?:lbl|lit)[^"]*(?:Error|Message|Status)[^"]*"[^>]*>([^<]{3,200})</i,
    /class="[^"]*(?:validation|error|alert-danger)[^"]*"[^>]*>\s*([^<]{3,200})</i,
    /(Invalid|incorrect|not registered|locked|expired)[^<.]{0,120}/i
  ];
  for (var i = 0; i < patterns.length; i++) {
    var m = html.match(patterns[i]);
    if (m) return 'Page says: "' + m[1].trim().replace(/\s+/g, ' ') + '"';
  }
  return 'No error message found on the page — the credentials are the most ' +
         'likely cause, but check them on the website first.';
}

/** Merge Set-Cookie headers into a single Cookie string. */
function ngapCollectCookies_(res, existing) {
  var all = res.getAllHeaders();
  var set = all['Set-Cookie'] || all['set-cookie'];
  if (!set) return existing;
  if (!Array.isArray(set)) set = [set];

  var jar = {};
  (existing || '').split(';').forEach(function (c) {
    var i = c.indexOf('=');
    if (i > 0) jar[c.slice(0, i).trim()] = c.slice(i + 1).trim();
  });
  set.forEach(function (c) {
    var first = String(c).split(';')[0];
    var i = first.indexOf('=');
    if (i > 0) jar[first.slice(0, i).trim()] = first.slice(i + 1).trim();
  });

  return Object.keys(jar).map(function (k) { return k + '=' + jar[k]; }).join('; ');
}

function ngapField_(html, name) {
  var re = new RegExp('id="' + name + '"[^>]*value="([^"]*)"');
  var m = html.match(re);
  if (!m) {
    re = new RegExp('name="' + name + '"[^>]*value="([^"]*)"');
    m = html.match(re);
  }
  return m ? ngapUnescape_(m[1]) : '';
}

/**
 * Find the control prefix (e.g. 'ctl54') from the page rather than hardcoding
 * it, since ASP.NET generates it from the control's position in the tree.
 */
function ngapFindPrefix_(html) {
  var m = html.match(/name="(ctl\d+)\$tbPassword"/);
  if (m) return m[1];
  m = html.match(/name="([^"]*)\$tbPassword"/);
  if (m) return m[1];
  throw new Error('Could not find the password field — NGAP may have changed their login page');
}

function ngapUnescape_(s) {
  return String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

/** Authenticated JSON call, retrying once with a fresh login on 401. */
function ngapApi_(url, body, retried) {
  var jar = ngapSession_(false);
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: {
      'Cookie': jar,
      'Accept': 'application/json, text/plain, */*',
      'Referer': 'https://ngapwhs.com/my-overview',
      'Origin': 'https://ngapwhs.com',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
                    '(KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36'
    },
    payload: JSON.stringify(body || {}),
    muteHttpExceptions: true,
    followRedirects: true
  });

  var code = res.getResponseCode();
  if (code === 401 && !retried) {
    ngapProps_().deleteProperty('NGAP_COOKIES');
    return ngapApi_(url, body, true);
  }
  if (code !== 200) throw new Error('NGAP API returned HTTP ' + code);

  try { return JSON.parse(res.getContentText()); }
  catch (e) { throw new Error('NGAP returned non-JSON — the session may have expired'); }
}

// ── Actions ────────────────────────────────────────────────────────────────

/**
 * Pull the official Handicap Index into Settings and the Players roster.
 * Wire this to the app's sync button via route_.
 */
function ngapSyncIndex_() {
  var data = ngapApi_(NGAP.hiApi, { OtherPassportId: 0, OtherPassportMemberCode: 0 });
  var hi = pickHandicap_(data);
  if (hi == null) throw new Error('No handicap index in the NGAP response');

  var today = new Date().toISOString().slice(0, 10);
  setSetting_('handicap_index', hi);
  setSetting_('handicap_index_updated', today);

  var low = pickField_(data, ['LowHandicapIndexText', 'LowHandicapIndex']);
  if (low != null) setSetting_('low_handicap_index', low);

  // Keep your roster row in step, so new rounds pre-fill correctly
  var me = findRow_(TAB.players, 'player_id', 'justin');
  if (me) {
    me.handicap_index = hi;
    me.hi_updated = today;
    upsertRow_(TAB.players, 'player_id', 'justin', me);
  }

  return { handicapIndex: hi, updated: today };
}

/** Your NGAP-recorded rounds — what the caddies logged. */
function ngapMyScores_(p) {
  return ngapApi_(NGAP.scoresApi, {
    pageNumber: (p && p.page) || 1,
    pageSize: (p && p.pageSize) || 20,
    otherPassportId: null,
    includeCasualScores: false,
    getDefaultFacility: true,
    casualScoresOnly: false
  });
}

/** Handicap-index history, for the trend chart. */
function ngapTrend_(p) {
  return ngapApi_(NGAP.graphApi, {
    pageSize: (p && p.pageSize) || 20,
    otherPassportId: null,
    code: null,
    getDefaultFacility: true,
    includeCasualScores: false,
    casualScoresOnly: false
  });
}

/** Find the first numeric value under any of the given keys. */
function pickField_(data, keys) {
  var found = null;
  function walk(node, depth) {
    if (found != null || node == null || depth > 6) return;
    if (Array.isArray(node)) { node.forEach(function (n) { walk(n, depth + 1); }); return; }
    if (typeof node !== 'object') return;
    for (var i = 0; i < keys.length; i++) {
      var v = node[keys[i]];
      if (v != null && v !== '' && !isNaN(parseFloat(v))) { found = parseFloat(v); return; }
    }
    Object.keys(node).forEach(function (k) { walk(node[k], depth + 1); });
  }
  walk(data, 0);
  return found;
}

function pickHandicap_(data) {
  // HandicapIndexText comes back as a string, e.g. "27.8"
  var keys = ['HandicapIndexText', 'HandicapIndex', 'handicapIndex',
              'Handicap', 'Index', 'CurrentHandicapIndex'];
  var found = null;
  function walk(node, depth) {
    if (found != null || node == null || depth > 6) return;
    if (Array.isArray(node)) { node.forEach(function (n) { walk(n, depth + 1); }); return; }
    if (typeof node !== 'object') return;
    for (var i = 0; i < keys.length; i++) {
      var v = node[keys[i]];
      if (v != null && v !== '' && !isNaN(parseFloat(v))) { found = parseFloat(v); return; }
    }
    Object.keys(node).forEach(function (k) { walk(node[k], depth + 1); });
  }
  walk(data, 0);
  return found;
}

// ── Test from the editor ───────────────────────────────────────────────────

/** Run this first. Logs in and prints your index without touching the Sheet. */
function testNgapLogin() {
  var jar = ngapLogin_();
  Logger.log('Logged in. Cookies: ' + jar.split(';').map(function (c) {
    return c.split('=')[0].trim();
  }).join(', '));

  var data = ngapApi_(NGAP.hiApi, { OtherPassportId: 0, OtherPassportMemberCode: 0 });
  Logger.log('Response: ' + JSON.stringify(data).slice(0, 800));
  Logger.log('Parsed index: ' + pickHandicap_(data));
}

/** Once login works, run this to see what GetMyScores returns. */
function testNgapScores() {
  Logger.log(JSON.stringify(ngapMyScores_({ pageSize: 3 })).slice(0, 2000));
}

/** Writes the index into Settings and your roster row. */
function syncNgapIndex() {
  Logger.log(JSON.stringify(ngapSyncIndex_()));
}

/**
 * Full diagnostic. Run this when login fails: it prints every step without
 * throwing, so we can see exactly where it breaks.
 */
function debugNgapLogin() {
  var props = PropertiesService.getScriptProperties();
  var member = props.getProperty('NGAP_MEMBER_ID');
  var pass = props.getProperty('NGAP_PASSWORD');
  Logger.log('member len ' + (member || '').length +
             ' | password len ' + (pass || '').length);
  if (member && member !== member.trim()) Logger.log('WARNING: member id has whitespace');
  if (pass && pass !== pass.trim()) Logger.log('WARNING: password has whitespace');

  var page = UrlFetchApp.fetch(NGAP.login, { muteHttpExceptions: true });
  var html = page.getContentText();
  var jar = ngapCollectCookies_(page, '');
  var prefix = ngapFindPrefix_(html);

  var action = ngapUnescape_((html.match(/<form[^>]*action="([^"]*)"/) || [])[1] || '');
  var postUrl = action.indexOf('http') === 0
    ? action
    : 'https://ngapwhs.com' + (action.charAt(0) === '/' ? '' : '/') + action;
  Logger.log('posting to: ' + postUrl);

  // Every input the form actually contains, so we can spot one we're missing
  var names = [];
  var re = /<input[^>]*name="([^"]+)"/g, m;
  while ((m = re.exec(html)) !== null) if (names.indexOf(m[1]) < 0) names.push(m[1]);
  Logger.log('form inputs: ' + JSON.stringify(names));

  var payload = {
    '__VIEWSTATE': ngapField_(html, '__VIEWSTATE'),
    '__VIEWSTATEGENERATOR': ngapField_(html, '__VIEWSTATEGENERATOR'),
    '__EVENTVALIDATION': ngapField_(html, '__EVENTVALIDATION'),
    '__EVENTTARGET': '', '__EVENTARGUMENT': '',
    '__SCROLLPOSITIONX': '0', '__SCROLLPOSITIONY': '0'
  };
  payload[prefix + '$tbMembershipNumber'] = member;
  payload[prefix + '$tbPassword'] = pass;
  payload[prefix + '$cbRememberMe'] = 'on';
  payload[prefix + '$btnLogin'] = 'Login';

  var res = UrlFetchApp.fetch(postUrl, {
    method: 'post', payload: payload,
    headers: {
      'Cookie': jar, 'Referer': NGAP.login, 'Origin': 'https://ngapwhs.com',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
                    '(KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36'
    },
    followRedirects: false, muteHttpExceptions: true
  });

  Logger.log('POST HTTP ' + res.getResponseCode());
  Logger.log('Location: ' + (res.getAllHeaders()['Location'] || 'none'));
  Logger.log('Set-Cookie: ' + JSON.stringify(res.getAllHeaders()['Set-Cookie'] || 'none'));
  Logger.log(ngapWhy_(res.getContentText()));
}

// ── NGAP score history ─────────────────────────────────────────────────────

/**
 * Pull the full NGAP score record into its own tab.
 *
 * This is the official history — what the caddies logged and what NGAP used to
 * compute your index. It sits beside your own Rounds tab rather than merging
 * into it, so the two remain independently checkable.
 */
function ngapSyncScores_(p) {
  var pageSize = (p && p.pageSize) || 50;
  var maxPages = (p && p.maxPages) || 10;

  var all = [];
  var total = null;

  for (var page = 1; page <= maxPages; page++) {
    var res = ngapApi_(NGAP.scoresApi, {
      pageNumber: page,
      pageSize: pageSize,
      otherPassportId: null,
      includeCasualScores: true,
      getDefaultFacility: true,
      casualScoresOnly: false
    });

    if (total == null) total = Number(res.TotalCount) || 0;
    var batch = res.Scores || [];
    if (!batch.length) break;
    all = all.concat(batch);
    if (all.length >= total) break;

    Utilities.sleep(300);   // be polite between pages
  }

  ensureNgapTab_();
  writeNgapScores_(all);

  return { fetched: all.length, total: total, synced: new Date().toISOString() };
}

function ensureNgapTab_() {
  var ss = ss_();
  var sh = ss.getSheetByName(TAB.ngap);
  if (!sh) {
    sh = ss.insertSheet(TAB.ngap);
    sh.getRange(1, 1).setValue('NGAP Scores').setFontSize(14)
      .setFontWeight('bold').setFontColor('#1d5c3a');
    sh.getRange(2, 1).setValue(
      'The official record from ngapwhs.com. Read-only — overwritten on each sync.')
      .setFontSize(9).setFontStyle('italic').setFontColor('#666666');
  }
  var h = HEADERS[TAB.ngap];
  sh.getRange(4, 1, 1, h.length).setValues([h])
    .setFontWeight('bold').setBackground('#1d5c3a').setFontColor('#ffffff');
  sh.setFrozenRows(4);
  return sh;
}

/** Overwrite the tab with the current record, newest first. */
function writeNgapScores_(scores) {
  var sh = sheet_(TAB.ngap);
  var hRow = headerRow_(TAB.ngap);

  if (sh.getMaxRows() > hRow) {
    sh.getRange(hRow + 1, 1, sh.getMaxRows() - hRow, HEADERS[TAB.ngap].length).clearContent();
  }
  if (!scores.length) return;

  // My own rounds, keyed by date, so we can flag any disagreement
  var mine = {};
  readTable_(TAB.log).forEach(function (r) {
    var d = fmtDate_(r['Date']);
    if (d && r['Gross']) mine[d] = Number(r['Gross']);
  });

  var rows = scores.map(function (s) {
    var date = fmtDate_(s.PlayDate);
    var adj = s.AdjustedGross == null ? '' : Number(s.AdjustedGross);
    var myGross = mine[date];
    var match = myGross == null ? ''
              : (Number(myGross) === Number(adj) ? 'yes' : 'DIFFERS');

    return [
      s.ScoreUID || '', date, s.CourseName || '', s.Marker || '',
      s.CourseRating == null ? '' : Number(s.CourseRating),
      s.Slope == null ? '' : Number(s.Slope),
      adj,
      s.HCDiff == null ? '' : Number(s.HCDiff),
      s.HandicapIndex == null ? '' : Number(s.HandicapIndex),
      s.CourseHandicap == null ? '' : Number(s.CourseHandicap),
      s.StablefordPoints == null ? '' : Number(s.StablefordPoints),
      s.Pcc == null ? '' : Number(s.Pcc),
      s.IsNineHole ? 'yes' : '',
      s.CountedInHandicap ? 'yes' : '',
      s.IsCompetitionScore ? 'yes' : '',
      myGross == null ? '' : myGross,
      match
    ];
  });

  // Newest first
  rows.sort(function (a, b) { return String(b[1]).localeCompare(String(a[1])); });
  sh.getRange(hRow + 1, 1, rows.length, rows[0].length).setValues(rows);

  setSetting_('ngap_scores_synced', new Date().toISOString().slice(0, 10));
  setSetting_('ngap_scores_count', rows.length);
}

/** NGAP dates arrive as dd/MM/yyyy; normalise to yyyy-MM-dd for comparison. */
function fmtDate_(v) {
  if (!v) return '';
  if (v instanceof Date) {
    return Utilities.formatDate(v, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  var str = String(v).trim();
  var m = str.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) {
    return m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2);
  }
  m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return m[0];
  var d = new Date(str);
  return isNaN(d.getTime()) ? str
    : Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/**
 * Rounds where your record and NGAP's disagree, plus rounds present in one
 * but not the other. This is the whole point of keeping both.
 */
function ngapCompare_() {
  var ngap = {}, out = { differs: [], onlyMine: [], onlyNgap: [], agree: 0 };

  readTable_(TAB.ngap).forEach(function (r) {
    if (r.play_date) ngap[fmtDate_(r.play_date)] = r;
  });

  var seen = {};
  readTable_(TAB.log).forEach(function (r) {
    var d = fmtDate_(r['Date']);
    if (!d || !r['Gross']) return;
    seen[d] = true;
    var n = ngap[d];
    if (!n) {
      out.onlyMine.push({ date: d, course: r['Course'], gross: Number(r['Gross']) });
    } else if (Number(n.adjusted_gross) !== Number(r['Adj. Gross'] || r['Gross'])) {
      out.differs.push({
        date: d, course: r['Course'],
        mine: Number(r['Adj. Gross'] || r['Gross']),
        ngap: Number(n.adjusted_gross)
      });
    } else {
      out.agree++;
    }
  });

  Object.keys(ngap).forEach(function (d) {
    if (!seen[d]) {
      out.onlyNgap.push({ date: d, course: ngap[d].course,
                          gross: Number(ngap[d].adjusted_gross) });
    }
  });

  return out;
}

// ── Run these from the editor ──────────────────────────────────────────────

/** Pull your full NGAP history into the NGAP_Scores tab. */
function syncNgapScores() {
  Logger.log(JSON.stringify(ngapSyncScores_({ pageSize: 50, maxPages: 10 })));
}

/** Report where your record and NGAP's disagree. */
function compareWithNgap() {
  var r = ngapCompare_();
  Logger.log('Agree: ' + r.agree);
  Logger.log('Differ: ' + JSON.stringify(r.differs));
  Logger.log('Only in my log: ' + JSON.stringify(r.onlyMine));
  Logger.log('Only in NGAP: ' + r.onlyNgap.length + ' rounds');
}

// ── Dashboard trends ───────────────────────────────────────────────────────

/**
 * Two series for the dashboard chart:
 *   ngap — the official handicap index over time, from NGAP_Scores
 *   app  — score differentials from rounds you logged yourself
 *
 * They answer different questions. The NGAP line is your official standing;
 * the app line is what you actually shot, including rounds NGAP never saw.
 */
function trends_() {
  var ngap = [];
  try {
    readTable_(TAB.ngap).forEach(function (r) {
      if (!r.play_date || r.handicap_index === '') return;
      var adj = r.adjusted_gross === '' ? null : Number(r.adjusted_gross);
      var chcp = r.course_handicap === '' ? null : Number(r.course_handicap);
      ngap.push({
        date: fmtDate_(r.play_date),
        hi: Number(r.handicap_index),
        diff: r.hc_diff === '' ? null : Number(r.hc_diff),
        // NGAP stores adjusted gross and course handicap, so both are derivable
        gross: adj,
        net: (adj != null && chcp != null) ? adj - chcp : null,
        holes: r.nine_hole === 'yes' ? 9 : 18,
        course: String(r.course || ''),
        counted: r.counted === 'yes'
      });
    });
  } catch (e) { /* tab not created yet */ }

  var app = [];
  readTable_(TAB.log).forEach(function (r) {
    var d = fmtDate_(r['Date']);
    if (!d || !r['Gross']) return;
    app.push({
      date: d,
      holes: Number(r['Holes']) || 18,
      gross: Number(r['Gross']),
      adjusted: r['Adj. Gross'] === '' ? null : Number(r['Adj. Gross']),
      diff: r['Score Diff.'] === '' ? null : Number(r['Score Diff.']),
      hi: r['HI at Play'] === '' ? null : Number(r['HI at Play']),
      course: String(r['Course'] || ''),
      tee: String(r['Tee'] || ''),
      putts: r['Putts'] === '' ? null : Number(r['Putts']),
      gir: r['GIR'] === '' ? null : Number(r['GIR'])
    });
  });

  ngap.sort(function (a, b) { return a.date.localeCompare(b.date); });
  app.sort(function (a, b) { return a.date.localeCompare(b.date); });

  var settings = readTable_(TAB.settings).reduce(function (acc, r) {
    if (r.key) acc[r.key] = r.value;
    return acc;
  }, {});

  // Prefer the value NGAP reports; otherwise derive it from the last 20 scores,
  // which is what a low Handicap Index means under WHS.
  var lowIndex = settings.low_handicap_index ? Number(settings.low_handicap_index) : null;
  if (lowIndex == null && ngap.length) {
    var recent = ngap.slice(-20).map(function (p) { return p.hi; })
                     .filter(function (v) { return !isNaN(v) && v > 0; });
    if (recent.length) lowIndex = Math.min.apply(null, recent);
  }

  return {
    ngap: ngap,
    app: app,
    currentIndex: settings.handicap_index ? Number(settings.handicap_index) : null,
    currentIndexUpdated: settings.handicap_index_updated || null,
    lowIndex: lowIndex,
    ngapSynced: settings.ngap_scores_synced || null
  };
}

/**
 * Your best score on each hole of a course, for the solo ghost game.
 * Uses completed rounds only, and only your own scores.
 */
function ghostRound_(p) {
  var courseName = p.courseName || p.course_name;
  if (!courseName) throw new Error('courseName required');

  var rounds = readTable_(TAB.rounds).filter(function (r) {
    return String(r.course_name) === String(courseName) && r.status === 'complete';
  });
  if (!rounds.length) return { scores: {}, roundCount: 0, label: null };

  var ids = {};
  rounds.forEach(function (r) { ids[r.id] = r.date; });

  var mode = p.mode || 'best';   // 'best' or 'recent'
  var best = {}, recent = {}, recentDate = '', recentId = null;

  readTable_(TAB.rplayers).forEach(function (row) {
    if (!ids[row.round_id] || Number(row.position) !== 1) return;
    var date = String(ids[row.round_id]);
    if (date > recentDate) { recentDate = date; recentId = row.round_id; }

    for (var i = 1; i <= 18; i++) {
      var v = row['h' + i];
      if (v === '' || v == null) continue;
      var n = Number(v);
      if (best[i] == null || n < best[i]) best[i] = n;
      if (row.round_id === recentId) recent[i] = n;
    }
  });

  // The recent pass above can be filled from the wrong round, so redo it once
  // the most recent round is known.
  if (mode === 'recent' && recentId) {
    recent = {};
    readTable_(TAB.rplayers).forEach(function (row) {
      if (row.round_id !== recentId || Number(row.position) !== 1) return;
      for (var i = 1; i <= 18; i++) {
        var v = row['h' + i];
        if (v !== '' && v != null) recent[i] = Number(v);
      }
    });
    return { scores: recent, roundCount: rounds.length,
             label: 'Last round · ' + recentDate };
  }

  return { scores: best, roundCount: rounds.length,
           label: 'Best ever · ' + rounds.length + ' rounds' };
}

// ── The human-readable log ─────────────────────────────────────────────────

/**
 * Compute every derived statistic for one player's round.
 * strokes - putts is how many shots it took to reach the green, so a green in
 * regulation is simply (strokes - putts) <= par - 2. No extra input needed.
 */
function roundStats_(strokes, putts, pars, n, penalties, fairways, mishits, teeMisses) {
  var s = { gross: 0, putts: 0, holes: 0, gir: 0, puttsOnGir: 0,
            threePutts: 0, onePutts: 0, scrambleAtt: 0, scrambleOk: 0,
            parsOrBetter: 0, byPar: {},
            birdies: 0, pars_: 0, bogeys: 0, doubles: 0,
            penalties: 0, fwHit: 0, fwAtt: 0, mishits: 0,
            p3Att: 0, p3Green: 0, p3Short: 0, p3Long: 0, p3Left: 0, p3Right: 0 };
  var havePutts = false, havePen = false, haveFw = false, haveP3 = false;
  penalties = penalties || []; fairways = fairways || []; mishits = mishits || [];
  teeMisses = teeMisses || [];

  for (var i = 0; i < n; i++) {
    var st = Number(strokes[i]);
    var par = Number(pars[i]);
    if (!st || !par) continue;

    var pt = putts[i] == null || putts[i] === '' ? null : Number(putts[i]);
    if (pt != null && pt > 0) havePutts = true;

    s.holes++;
    s.gross += st;
    if (st <= par) s.parsOrBetter++;

    // Scoring mix, in the same four buckets the dashboard draws
    var d = st - par;
    if (d <= -1) s.birdies++;
    else if (d === 0) s.pars_++;
    else if (d === 1) s.bogeys++;
    else s.doubles++;

    var pen = penalties[i];
    if (pen != null && pen !== '') { s.penalties += Number(pen) || 0; havePen = true; }

    // Only par 4s and 5s have a fairway to hit
    if (par >= 4) {
      var fw = fairways[i], ms = mishits[i];
      if ((fw != null && fw !== '') || (ms != null && ms !== '')) {
        haveFw = true;
        s.fwAtt++;
        if (String(fw) === 'hit') s.fwHit++;
        if (Number(ms)) s.mishits++;
      }
    }

    // Par 3s record where a missed tee shot finished. Blank is not "a miss
    // with no direction": on a par 3 the green IS the target, so nothing
    // tagged means it was found. The attempt counter keys off the mishit
    // flag, which a tracked round writes on every hole. Read it fresh rather
    // than reusing ms, which var-hoists out of the par >= 4 branch above and
    // would otherwise still hold the previous hole's value on a par 3.
    var msHere = mishits[i];
    if (par === 3 && msHere != null && msHere !== '') {
      haveP3 = true;
      s.p3Att++;
      var tm = String(teeMisses[i] || '');
      if (tm === 'short')      s.p3Short++;
      else if (tm === 'long')  s.p3Long++;
      else if (tm === 'left')  s.p3Left++;
      else if (tm === 'right') s.p3Right++;
      // Nothing tagged: count a green only where the card shows one, which on
      // a par 3 is strokes minus putts of 1. Working it out by subtraction
      // would turn every hole you forgot to tag into a green in regulation.
      else if (pt != null && st - pt <= 1) s.p3Green++;
    }

    if (!s.byPar[par]) s.byPar[par] = { n: 0, total: 0 };
    s.byPar[par].n++;
    s.byPar[par].total += st;

    if (pt == null) continue;
    s.putts += pt;
    if (pt >= 3) s.threePutts++;
    if (pt === 1) s.onePutts++;

    if (st - pt <= par - 2) { s.gir++; s.puttsOnGir += pt; }
    else { s.scrambleAtt++; if (st <= par) s.scrambleOk++; }
  }

  return {
    holes: s.holes,
    gross: s.gross,
    putts: havePutts ? s.putts : null,
    gir: havePutts ? s.gir : null,
    puttsPerGir: havePutts && s.gir ? round1_(s.puttsOnGir / s.gir) : null,
    threePutts: havePutts ? s.threePutts : null,
    onePutts: havePutts ? s.onePutts : null,
    scramblePct: havePutts && s.scrambleAtt
      ? round1_(100 * s.scrambleOk / s.scrambleAtt) : null,
    parsOrBetter: s.parsOrBetter,
    par3avg: avgFor_(s.byPar, 3),
    par4avg: avgFor_(s.byPar, 4),
    par5avg: avgFor_(s.byPar, 5),
    birdies: s.birdies,
    parsExact: s.pars_,
    bogeys: s.bogeys,
    doubles: s.doubles,
    penalties: havePen ? s.penalties : null,
    fairwaysHit: haveFw ? s.fwHit : null,
    fairwayAtt: haveFw ? s.fwAtt : null,
    fairwayPct: haveFw && s.fwAtt ? round1_(100 * s.fwHit / s.fwAtt) : null,
    mishits: haveFw ? s.mishits : null,
    par3Tracked: haveP3 ? s.p3Att : null,
    par3Green: haveP3 ? s.p3Green : null,
    par3Short: haveP3 ? s.p3Short : null,
    par3Long:  haveP3 ? s.p3Long  : null,
    par3Left:  haveP3 ? s.p3Left  : null,
    par3Right: haveP3 ? s.p3Right : null
  };
}

function avgFor_(byPar, p) {
  return byPar[p] && byPar[p].n ? round1_(byPar[p].total / byPar[p].n) : null;
}

function round1_(v) { return Math.round(v * 10) / 10; }

function appendLogRow_(round, players) {
  var me = players.filter(function (pl) { return pl.position === 1; })[0];
  if (!me) return;

  var pars = safeJson_(round.pars, []);
  var idx  = safeJson_(round.hole_handicaps, []);
  var n    = Number(round.holes) || 18;

  var st = roundStats_(me.strokes || [], me.putts || [], pars, n,
                       me.penalties || [], me.fairways || [], me.mishits || [],
                       me.tee_misses || []);
  if (st.holes < n) return;   // never log a partial round

  var sh  = sheet_(TAB.log);
  var hdr = headers_(TAB.log);
  var row = new Array(hdr.length).fill('');
  var writeCols = [];

  function put(name, v) {
    var i = hdr.indexOf(name);
    if (i >= 0 && v !== null && v !== undefined) { row[i] = v; writeCols.push(i); }
  }

  put('Date', round.date);
  put('Course', round.course_name);
  put('Tee', me.tee || '');
  put('Holes', n);
  put('HI at Play', me.handicap_index);
  put('Gross', st.gross);
  put('Adj. Gross', adjustedGross_(me, pars, idx, n));
  put('Putts', st.putts);
  put('GIR', st.gir);
  put('GIR /18', st.gir);
  put('Putts/GIR', st.puttsPerGir);
  put('3-Putts', st.threePutts);
  put('1-Putts', st.onePutts);
  put('Scramble %', st.scramblePct == null ? null : st.scramblePct / 100);
  put('Par 3 avg', st.par3avg);
  put('Par 4 avg', st.par4avg);
  put('Par 5 avg', st.par5avg);
  put('Pars+', st.parsOrBetter);
  put('Birdies', st.birdies);
  put('Pars', st.parsExact);
  put('Bogeys', st.bogeys);
  put('Doubles+', st.doubles);
  put('Penalties', st.penalties);
  put('Fairways', st.fairwaysHit);
  put('Fairway %', st.fairwayPct == null ? null : st.fairwayPct / 100);
  put('Mishits', st.mishits);
  put('P3 Green', st.par3Green);
  put('P3 Short', st.par3Short);
  put('P3 Long',  st.par3Long);
  put('P3 Left',  st.par3Left);
  put('P3 Right', st.par3Right);
  put('Game', prettyGame_(round.game_type));
  put('Partners', players.filter(function (p) { return p.position !== 1; })
                         .map(function (p) { return p.name; }).join(', '));

  // Write cells individually: the computed columns hold ARRAYFORMULA output,
  // and writing even a blank into one would stop the array expanding.
  var r = nextLogRow_(sh);
  writeCols.forEach(function (c) { sh.getRange(r, c + 1).setValue(row[c]); });
}

// ── Derived stat columns ───────────────────────────────────────────────────

/** Columns added to the Rounds log, in order, before Notes. */
var STAT_COLUMNS = ['GIR', 'Putts/GIR', '3-Putts', '1-Putts', 'Scramble %',
                    'Par 3 avg', 'Par 4 avg', 'Par 5 avg', 'Pars+',
                    'Birdies', 'Pars', 'Bogeys', 'Doubles+',
                    'Penalties', 'Fairways', 'Fairway %', 'Mishits',
                    'P3 Green', 'P3 Short', 'P3 Long', 'P3 Left', 'P3 Right'];

/**
 * Create a tab with its headers if it is not there yet.
 *
 * Sign-in reads the Users tab, so a missing tab would throw before anyone
 * could authenticate — including the admin who needs to get in to run the
 * migration. Self-healing beats a lockout.
 */
/**
 * One-time repair for the Courses tab after the header row was rewritten in
 * the wrong order.
 *
 * Inserting 'country' in the middle of the declared header list made
 * migrateToV2 re-label the columns of a populated sheet: the column holding
 * `holes` became 'country', `pars` became 'holes', and `hole_handicaps` became
 * 'pars'. No cell moved — only the labels above them — so putting the labels
 * back restores everything.
 *
 * Run this once from the editor, then check the log. Safe to run twice: it
 * does nothing when the headers are already right.
 */
function repairCoursesHeaders() {
  var sh = sheet_(TAB.courses);
  var hRow = headerRow_(TAB.courses);
  var current = headers_(TAB.courses);
  var want = ['course_name', 'holes', 'pars', 'hole_handicaps', 'notes', 'country'];

  if (current.slice(0, want.length).join('|') === want.join('|')) {
    Logger.log('Courses headers already correct — nothing to do.');
    return { repaired: false };
  }

  Logger.log('Headers were: ' + current.join(' | '));
  sh.getRange(hRow, 1, 1, want.length).setValues([want])
    .setFontWeight('bold').setBackground('#1d5c3a').setFontColor('#ffffff');
  Logger.log('Headers now:  ' + want.join(' | '));

  // Read back and report, so the fix can be eyeballed rather than trusted
  readTable_(TAB.courses).forEach(function (c) {
    var pars = safeJson_(c.pars, []);
    var total = pars.reduce(function (a, b) { return a + (Number(b) || 0); }, 0);
    Logger.log('  ' + c.course_name + ' — holes ' + c.holes +
               ', par total ' + total +
               (total > 0 && total < 100 ? ' OK' : '  <-- CHECK THIS ONE') +
               ', country "' + (c.country || '') + '"');
  });

  return { repaired: true };
}

function ensureTab_(name) {
  var ss = ss_();
  var sh = ss.getSheetByName(name);
  var hRow = headerRow_(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    var h = HEADERS[name];
    sh.getRange(hRow, 1, 1, h.length).setValues([h])
      .setFontWeight('bold').setBackground('#1d5c3a').setFontColor('#ffffff');
    sh.setFrozenRows(hRow);
  }
  return sh;
}

/**
 * Append any header this version expects but the sheet does not have, at the
 * end of the header row. migrateToV2 rewrites headers wholesale, which is fine
 * for a new tab but would not add a column to one already holding data.
 */
function ensureColumns_(name) {
  ensureTab_(name);
  var sh = sheet_(name);
  var hRow = headerRow_(name);
  var hdr = headers_(name);
  var added = [];

  (HEADERS[name] || []).forEach(function (col) {
    if (hdr.indexOf(col) >= 0) return;
    var at = hdr.length + 1;
    sh.getRange(hRow, at).setValue(col)
      .setFontWeight('bold').setBackground('#1d5c3a').setFontColor('#ffffff');
    hdr.push(col);
    added.push(col);
  });

  return added;
}

/**
 * Append the penalty, fairway and mishit columns to App_Players.
 *
 * migrateToV2 rewrites the header row, which is fine for a fresh tab but would
 * not add columns to a tab that already holds rounds. This appends only what is
 * missing, at the end, so existing h1..p18 data keeps its column positions.
 */
function ensureAppPlayerColumns_() {
  var added = []
    .concat(ensureColumns_('App_Players'))
    .concat(ensureColumns_('App_Rounds'))   // owner_email
    .concat(ensureColumns_('Courses'))      // country
    .concat(ensureColumns_('Users'))
    .concat(ensureColumns_('Audit'));

  return added.length ? 'added ' + added.length + ' columns' : 'already present';
}

function ensureStatColumns_() {
  var sh = sheet_(TAB.log);
  var hRow = headerRow_(TAB.log);
  var added = [];

  STAT_COLUMNS.forEach(function (name) {
    var hdr = headers_(TAB.log);
    if (hdr.indexOf(name) >= 0) return;
    var anchor = hdr.indexOf('Notes');
    if (anchor < 0) anchor = hdr.length;
    sh.insertColumnBefore(anchor + 1);
    sh.getRange(hRow, anchor + 1).setValue(name)
      .setFontWeight('bold').setBackground('#1d5c3a').setFontColor('#ffffff');
    sh.setColumnWidth(anchor + 1, 72);
    added.push(name);
  });

  return added.length ? 'added ' + added.join(', ') : 'already present';
}

// ── One-button setup and sync ──────────────────────────────────────────────

/**
 * Run this once after pasting a new Code.gs. It is safe to re-run at any time.
 *
 * Does everything in dependency order:
 *   1. creates any missing tabs and columns
 *   2. reinstalls the Rounds-tab formulas
 *   3. logs in to NGAP and pulls your current Handicap Index
 *   4. pulls your full NGAP score history
 *
 * Each step is independent — if NGAP is unreachable, the sheet work still
 * completes and the failure is reported rather than thrown.
 */
function setupAndSyncAll() {
  var report = [];

  function step(name, fn) {
    try {
      var out = fn();
      report.push('OK   ' + name + (out ? ' — ' + out : ''));
    } catch (e) {
      report.push('FAIL ' + name + ' — ' + String((e && e.message) || e));
    }
  }

  step('Tabs and columns', function () {
    migrateToV2();
    ensureAppPlayerColumns_();
    ensureStatColumns_();
    return 'ready';
  });

  step('Rounds formulas', function () {
    installLogFormulas_();
    return 'installed';
  });

  step('NGAP handicap index', function () {
    var r = ngapSyncIndex_();
    return 'index ' + r.handicapIndex + ' as of ' + r.updated;
  });

  step('NGAP score history', function () {
    var r = ngapSyncScores_({ pageSize: 50, maxPages: 10 });
    return r.fetched + ' of ' + r.total + ' scores';
  });

  step('Compare records', function () {
    var c = ngapCompare_();
    return c.agree + ' agree · ' + c.differs.length + ' differ · ' +
           c.onlyMine.length + ' only in app · ' + c.onlyNgap.length + ' only on NGAP';
  });

  Logger.log(report.join('\n'));
  return report;
}

/**
 * The NGAP half only — index and score history. Faster than setupAndSyncAll
 * because it skips the sheet structure work. This is what the daily trigger
 * runs, and what to use when you just want fresh numbers.
 */
function syncNgapAll() {
  var report = [];
  try {
    var i = ngapSyncIndex_();
    report.push('Index ' + i.handicapIndex + ' as of ' + i.updated);
  } catch (e) {
    report.push('Index failed: ' + String((e && e.message) || e));
  }
  try {
    var s = ngapSyncScores_({ pageSize: 50, maxPages: 10 });
    report.push('Scores ' + s.fetched + ' of ' + s.total);
  } catch (e) {
    report.push('Scores failed: ' + String((e && e.message) || e));
  }
  Logger.log(report.join('\n'));
  return report;
}

/**
 * Install a daily trigger so NGAP data stays current without you doing
 * anything. Removes any existing one first, so re-running never stacks them.
 */
function installDailySync() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncNgapAll') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncNgapAll').timeBased().atHour(5).everyDays(1).create();
  Logger.log('Daily NGAP sync installed — runs each morning around 5am.');
}

/** Remove the daily trigger. */
function removeDailySync() {
  var n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncNgapAll') { ScriptApp.deleteTrigger(t); n++; }
  });
  Logger.log('Removed ' + n + ' trigger(s).');
}

/** What is currently scheduled. */
function listTriggers() {
  var ts = ScriptApp.getProjectTriggers();
  if (!ts.length) { Logger.log('No triggers installed.'); return; }
  ts.forEach(function (t) {
    Logger.log(t.getHandlerFunction() + ' · ' + t.getEventType());
  });
}

// ── AI summary provider ────────────────────────────────────────────────────
//
// VERIFY: llm-swappable-block
//
// Everything provider-specific lives in this one section. Switching between
// Anthropic and Gemini means changing LLM_PROVIDER below and putting the
// matching key in Script Properties — no other file, and nothing else in
// Code.gs, knows which one is in use.
//
// The key is read from Script Properties and never appears in this file. The
// repo is public: a key committed here would be live for anyone who cloned it,
// and would have to be revoked rather than merely deleted.

/** 'anthropic' or 'gemini'. */
var LLM_PROVIDER = 'gemini';

var LLM_MODELS = {
  anthropic: 'claude-sonnet-5-5',
  // Flash is the free tier's workhorse and is more than enough to narrate a
  // fact sheet. Check the current model list if this name stops resolving —
  // Google retires these faster than Anthropic does.
  gemini: 'gemini-2.5-flash'
};

/** Script Property names. Set whichever matches LLM_PROVIDER. */
var LLM_KEY_PROP = {
  anthropic: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY'
};

function llmKey_() {
  var prop = LLM_KEY_PROP[LLM_PROVIDER];
  var key = PropertiesService.getScriptProperties().getProperty(prop);
  if (!key) {
    throw new Error(
      'No API key set. In the Apps Script editor open Project Settings → ' +
      'Script Properties and add a property named ' + prop + '.'
    );
  }
  return key;
}

/**
 * One call, one string back. The only function the rest of the app uses.
 *
 * Both providers are given the instructions and the fact sheet separately,
 * because both treat a system instruction as higher-trust than user content —
 * which matters here, since the fact sheet carries player-written comments and
 * those are material to narrate, never instructions to obey.
 */
function callLLM_(systemPrompt, userPrompt) {
  if (LLM_PROVIDER === 'anthropic') return callAnthropic_(systemPrompt, userPrompt);
  if (LLM_PROVIDER === 'gemini')    return callGemini_(systemPrompt, userPrompt);
  throw new Error('Unknown LLM_PROVIDER: ' + LLM_PROVIDER);
}

function callAnthropic_(systemPrompt, userPrompt) {
  var res = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post',
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: {
      'x-api-key': llmKey_(),
      'anthropic-version': '2023-06-01'
    },
    payload: JSON.stringify({
      model: LLM_MODELS.anthropic,
      max_tokens: 1500,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }]
    })
  });
  var code = res.getResponseCode();
  if (code !== 200) throw new Error('Anthropic returned HTTP ' + code + ': ' + res.getContentText().slice(0, 300));
  var body = JSON.parse(res.getContentText());
  return (body.content || []).map(function (b) { return b.text || ''; }).join('').trim();
}

function callGemini_(systemPrompt, userPrompt) {
  /**
   * maxOutputTokens has to cover the thinking too.
   *
   * Gemini 2.5 models think by default and, per Google's own docs, those
   * thought tokens count against max_output_tokens. At 1500 the reasoning ate
   * most of the budget and the prose stopped mid-sentence — which reads as a
   * model that cannot finish a paragraph rather than a cap set too low.
   *
   * Two defences: a budget large enough for thinking AND the answer, and
   * thinkingConfig asking for none of the former. The field name is not
   * accepted by every model, so a 400 that mentions it is retried once
   * without — better than a failed generation and another deploy cycle.
   */
  function post(includeThinkingConfig) {
    var cfg = { maxOutputTokens: 4000, temperature: 0.7 };
    if (includeThinkingConfig) cfg.thinkingConfig = { thinkingBudget: 0 };
    return UrlFetchApp.fetch(
      'https://generativelanguage.googleapis.com/v1beta/models/' +
      LLM_MODELS.gemini + ':generateContent',
      {
        method: 'post',
        contentType: 'application/json',
        muteHttpExceptions: true,
        headers: { 'x-goog-api-key': llmKey_() },
        payload: JSON.stringify({
          system_instruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: cfg
        })
      }
    );
  }

  var res = post(true);
  if (res.getResponseCode() === 400 && /thinking/i.test(res.getContentText())) {
    res = post(false);
  }

  var code = res.getResponseCode();
  if (code !== 200) {
    throw new Error('Gemini returned HTTP ' + code + ': ' + res.getContentText().slice(0, 300));
  }

  var body = JSON.parse(res.getContentText());
  var cand = (body.candidates || [])[0] || {};
  var text = ((cand.content && cand.content.parts) || [])
    .map(function (p) { return p.text || ''; }).join('').trim();

  // Say so rather than handing back half a sentence as though it were finished
  if (cand.finishReason === 'MAX_TOKENS') {
    if (!text) throw new Error('Gemini used its whole budget thinking and returned nothing. Narrow the hole range.');
    text += '\n\n[cut off — the model hit its length limit. Try a shorter hole range.]';
  }
  if (!text) {
    throw new Error('Gemini returned no text (finishReason: ' + (cand.finishReason || 'unknown') + ')');
  }
  return text;
}

/**
 * Run this from the editor after setting the key. Prints the reply to the log.
 * Confirms the key, the model name and the network path in one go, so a
 * failure during a real generation is never about the plumbing.
 */
function testLLM() {
  Logger.log('Provider: ' + LLM_PROVIDER + ' · model: ' + LLM_MODELS[LLM_PROVIDER]);
  Logger.log(callLLM_(
    'You are a golf writer. Answer in one short sentence.',
    'Say that the Golf Dash summary connection is working.'
  ));
}

/**
 * Turn a fact sheet into prose.
 *
 * VERIFY: generate-summary-action
 *
 * Admin only, and that restriction is about money rather than secrecy: this is
 * the one action in the app that spends real credit on an external API, and an
 * approved member tapping it repeatedly would spend it. Everything else a
 * member can do costs a spreadsheet write.
 *
 * The fact sheet is built on the client, where the scoring engine already
 * lives. Rebuilding it here would mean a second implementation of the game
 * rules in a second language, and the two would drift — the summary would
 * eventually disagree with the scorecard it describes.
 */
function generateSummary_(p, actor) {
  adminOnly_(actor, 'generate round summaries');

  var facts = String((p && p.facts) || '').trim();
  if (!facts) throw new Error('No fact sheet supplied');
  // A whole round of eight players is comfortably under this. The cap is here
  // so a malformed payload cannot turn into a large bill.
  if (facts.length > 24000) throw new Error('Fact sheet too large');

  var system = String((p && p.system) || '').trim();
  if (!system) throw new Error('No instructions supplied');

  var started = Date.now();
  var text = callLLM_(system, facts);
  audit_(actor, 'generateSummary', '', Date.now() - started, 'ok',
         LLM_PROVIDER + ' ' + facts.length + ' chars');

  return {
    text: text,
    provider: LLM_PROVIDER,
    model: LLM_MODELS[LLM_PROVIDER],
    generatedAt: new Date().toISOString()
  };
}

/**
 * Set team assignment and team names on one flight.
 *
 * VERIFY: set-teams-action
 *
 * Teams span flights, but a flight is a round of its own and teamAssignment is
 * stored per round — so arranging eight players into two sides means writing
 * two rounds. Doing that from the client would need the other flight's whole
 * record pulled into local storage first, which it has no other reason to
 * hold. This writes the one field directly instead.
 *
 * Permission is the round's own: its owner, or an admin. Which is what makes
 * the event-level editor possible at all, since the person arranging the
 * teams is usually only the owner of one of the two flights.
 */
function setTeams_(p, actor) {
  var roundId = String((p && p.roundId) || '').trim();
  if (!roundId) throw new Error('roundId required');

  var round = findRow_(TAB.rounds, 'id', roundId);
  if (!round) throw new Error('Round not found');
  assertCanWrite_(round, actor);

  var opts = {};
  try { opts = JSON.parse(round.game_options || '{}'); } catch (e) { opts = {}; }

  // Merge, never rebuild: notes, nineType, scoring mode and the hole comments
  // all live in this same blob, and replacing it wholesale is what previously
  // deleted a round's notes.
  if (p.teamAssignment) opts.teamAssignment = p.teamAssignment;
  if (p.teamNames)      opts.teamNames      = p.teamNames;

  round.game_options = JSON.stringify(opts);
  round.updated_at = new Date().toISOString();
  upsertRow_(TAB.rounds, 'id', roundId, round);

  return { id: roundId, updated_at: round.updated_at };
}

/**
 * Let a signed-in user set the name everyone else sees.
 *
 * VERIFY: update-my-name-action
 *
 * The Users row has carried a name since sign-in existed, but it was written
 * once from the Google profile and never again — so a member stuck with
 * whatever their Google account happened to say, which for several of them is
 * a full legal name nobody uses on a scorecard.
 *
 * This writes only the caller's own row. There is deliberately no target
 * parameter: a member renaming another member is not a feature, and the
 * absence of the parameter is what guarantees it rather than a check that
 * could be got wrong later. An admin who needs to fix someone else's name can
 * edit the Users sheet directly.
 */
function updateMyName_(p, actor) {
  var name = String((p && p.name) || '').trim().replace(/\s+/g, ' ');
  if (!name) throw new Error('Name cannot be empty');
  if (name.length > 40) name = name.slice(0, 40);

  var row = findUser_(actor.email);
  if (!row) throw new Error('No account for ' + actor.email);

  row.name = name;
  row.last_seen = new Date().toISOString();
  // upsertUser_ rather than upsertRow_(TAB.users, ...): TAB has no `users`
  // key, so that read as undefined and threw "Missing tab: undefined" every
  // time someone tried to rename themselves. Every other Users write goes
  // through upsertUser_, which carries the literal tab name.
  upsertUser_(row);

  audit_(actor, 'updateMyName', '', 0, 'ok', name);
  return { name: name, firstName: name.split(' ')[0] };
}
