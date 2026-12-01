/**
 * Golf Game Engine
 * Calculates game results hole-by-hole for:
 *   best_ball, best_ball_pairs, high_low, high_low_pairs,
 *   niners (3 players), twelves (4 players), match_play, match_play_indiv,
 *   skins, stableford, and the two solo modes (no game / vs a ghost round)
 */

export type GameType =
  | "team_stroke"
  | "best_ball"
  | "best_ball_pairs"
  | "high_low"
  | "high_low_pairs"
  | "niners"
  | "twelves"
  | "match_play"
  | "match_play_indiv"
  | "skins"
  | "stableford"
  | "quota"
  | "solo_none"
  | "solo_ghost";

/**
 * scoringMode:
 *   "net_auto" — subtract handicap strokes per hole, distributed by stroke index
 *   "gross"    — use raw strokes, no handicap applied
 *
 * There was a third, "net_manual", offered as "Net — manual HCP". It claimed
 * to apply the course handicap as a flat round reduction, but it reached the
 * same handicapStrokesOnHole() distribution as net_auto and so produced
 * byte-identical results on every round ever played. It was a third choice
 * that changed nothing — and since a course handicap can be edited directly
 * per player, it never had a job net_auto could not do. Removed.
 *
 * Rounds saved before this still carry scoringMode: "net_manual" in their
 * stored gameOptions. Nothing migrates them: the normalisation below treats
 * anything that is not "gross" as net, which is exactly what those rounds
 * already did, so their scores do not move by a single point.
 */
export type ScoringMode = "net_auto" | "gross";

export interface GameOptions {
  // Scoring
  scoringMode?: ScoringMode;     // default "net_auto"

  // high_low / high_low_pairs
  ptsPerHole?: number;           // 1 or 2
  secondScoreTiebreaker?: boolean;
  // best_ball / best_ball_pairs
  pairsTiebreaker?: boolean;

  // Team assignment override: index = player sort order, value = team number (1, 2, 3)
  // If absent, fall back to position-based (pos 1-2 = T1, pos 3-4 = T2)
  teamAssignment?: number[];

  // Solo/ghost flags (existing)
  solo?: boolean;
  ghost?: boolean;

  /**
   * team_stroke: how many of a side's scores count on each hole.
   * Unset or 0 counts every score (aggregate); 2 counts the best two.
   */
  countingScores?: number;

  // skins: carry a tied hole's skin forward onto the next hole
  carryOver?: boolean;           // default true
  skinValue?: number;            // points per skin, default 1

  // stableford: points awarded relative to net par
  stablefordPoints?: {
    albatross?: number; eagle?: number; birdie?: number;
    par?: number; bogey?: number; double?: number;
  };
  modifiedStableford?: boolean;  // aggressive scale used in some tournaments

  // solo_ghost: the round being played against, per hole
  ghostScores?: Record<number, number>;   // hole -> strokes
  ghostLabel?: string;                    // e.g. "Best round · 12 Jul"
}

/** Standard WHS-style Stableford: points against net par. */
export const STABLEFORD_DEFAULT = {
  albatross: 5, eagle: 4, birdie: 3, par: 2, bogey: 1, double: 0,
};

/** Modified Stableford rewards risk: bogeys cost you, eagles pay well. */
export const STABLEFORD_MODIFIED = {
  albatross: 8, eagle: 5, birdie: 2, par: 0, bogey: -1, double: -3,
};

/** Points for one hole, given strokes relative to net par. */
export function stablefordPointsFor(
  toNetPar: number,
  scale: { albatross?: number; eagle?: number; birdie?: number;
           par?: number; bogey?: number; double?: number } = STABLEFORD_DEFAULT,
): number {
  const s = { ...STABLEFORD_DEFAULT, ...scale };
  if (toNetPar <= -3) return s.albatross;
  if (toNetPar === -2) return s.eagle;
  if (toNetPar === -1) return s.birdie;
  if (toNetPar === 0) return s.par;
  if (toNetPar === 1) return s.bogey;
  return s.double;   // double bogey or worse scores nothing (or a penalty)
}

/**
 * Quota scale: bogey 1, par 2, birdie 3, eagle 4 — scored off gross, which is
 * the conventional quota game. Distinct from Stableford's net scale, where a
 * double bogey scores nothing.
 */
export const STABLEFORD_QUOTA = {
  albatross: 6, eagle: 4, birdie: 3, par: 2, bogey: 1, double: 0,
};

/** Points a player must beat to make their quota. */
export function quotaTarget(courseHandicap: number): number {
  return Math.max(0, 36 - Math.round(courseHandicap));
}

export interface Player {
  id: number;
  name: string;
  courseHandicap: number;
  position: number; // 1-4
}

/** Get the team number for a player: uses teamAssignment if present, else position-based (1-2=T1, 3-4=T2) */
export function playerTeam(player: Player, players: Player[], teamAssignment?: number[]): number {
  if (teamAssignment && teamAssignment.length > 0) {
    // teamAssignment is indexed by player sort order (by position)
    const sorted = [...players].sort((a, b) => a.position - b.position);
    const idx = sorted.findIndex(p => p.id === player.id);
    return idx >= 0 && idx < teamAssignment.length ? teamAssignment[idx] : player.position <= 2 ? 1 : 2;
  }
  return player.position <= 2 ? 1 : 2;
}

// Returns net score given gross, course handicap, hole handicap ranking (1=hardest), totalHoles
export function netScore(gross: number, courseHandicap: number, holeHcpRank: number, totalHoles: number): number {
  const strokes = handicapStrokesOnHole(courseHandicap, holeHcpRank, totalHoles);
  return gross - strokes;
}

export function handicapStrokesOnHole(courseHandicap: number, holeHcpRank: number, totalHoles: number): number {
  if (courseHandicap <= 0) return 0;
  const full = Math.floor(courseHandicap / totalHoles);
  const remainder = courseHandicap % totalHoles;
  return full + (holeHcpRank <= remainder ? 1 : 0);
}

/** Compute the "playing score" for a player on a hole based on scoring mode */
function playingScore(
  gross: number,
  courseHandicap: number,
  holeHcpRank: number,
  totalHoles: number,
  mode: ScoringMode
): number {
  // Tested against "gross" rather than for "net_auto" on purpose: this is what
  // makes the removal of net_manual a no-op for rounds already saved with it.
  // Any unrecognised or legacy mode falls through to net, which is what every
  // one of those rounds was already scored as.
  if (mode === "gross") return gross;
  return netScore(gross, courseHandicap, holeHcpRank, totalHoles);
}

export interface HoleResult {
  hole: number;
  // For each player: points won this hole
  points: Record<number, number>; // playerId -> points
  // Which playerIds won this hole
  winners: number[];
  note?: string; // e.g. "Tie", "Eagle!"
}

// Compute hole results for the full round
export function computeGameResults(
  players: Player[],
  // gross strokes per player per hole: { [playerId]: { [hole]: strokes } }
  grossScores: Record<number, Record<number, number | null>>,
  pars: number[],
  holeHandicaps: number[], // holeHandicaps[i] = handicap rank for hole i+1
  holes: number,
  gameType: GameType,
  options: GameOptions = {}
): HoleResult[] {
  const results: HoleResult[] = [];
  const totalHoles = holes;
  const mode: ScoringMode = options.scoringMode ?? "net_auto";

  // Skins: value riding on the current hole, grows when a hole is halved
  const skinValue = options.skinValue ?? 1;
  const carryOver = options.carryOver ?? true;
  let carried = 0;

  for (let h = 1; h <= totalHoles; h++) {
    const holeIdx = h - 1;
    const par = pars[holeIdx] ?? 4;
    const hcpRank = holeHandicaps[holeIdx] ?? h;
    const holeResult: HoleResult = { hole: h, points: {}, winners: [] };
    players.forEach(p => { holeResult.points[p.id] = 0; });

    // Playing scores for this hole (net or gross)
    const playScores: Record<number, number | null> = {};
    players.forEach(p => {
      const g = grossScores[p.id]?.[h] ?? null;
      if (g == null) { playScores[p.id] = null; }
      else { playScores[p.id] = playingScore(g, p.courseHandicap, hcpRank, totalHoles, mode); }
    });

    const anyNull = players.some(p => playScores[p.id] == null);

    const ta = options.teamAssignment;

    switch (gameType) {
      case "best_ball":
      case "match_play": {
        if (!anyNull) {
          // Group players by team (supports T1, T2, T3 via teamAssignment)
          const teamMap: Record<number, Player[]> = {};
          players.forEach(p => {
            const t = playerTeam(p, players, ta);
            if (!teamMap[t]) teamMap[t] = [];
            teamMap[t].push(p);
          });
          const teamNums = Object.keys(teamMap).map(Number).sort();
          // Best score per team
          const teamBest: Record<number, number> = {};
          teamNums.forEach(t => {
            teamBest[t] = Math.min(...teamMap[t].map(p => playScores[p.id]!));
          });
          const minScore = Math.min(...Object.values(teamBest));
          const winningTeams = teamNums.filter(t => teamBest[t] === minScore);
          const pts = options.ptsPerHole ?? 1;
          if (winningTeams.length === 1) {
            const wt = winningTeams[0];
            // Award pts to the first (representative) player only so team total = pts, not pts * teamSize
            const rep = teamMap[wt][0];
            holeResult.points[rep.id] = pts;
            holeResult.winners = teamMap[wt].map(p => p.id);
          } else {
            holeResult.note = "Tie";
          }
        }
        break;
      }

      /**
       * Team stroke play.
       *
       * VERIFY: team-stroke-lower-wins
       *
       * The only format here where a LOWER total wins, which is why
       * lowerWins() exists below — every display that ranks sides has to flip
       * for it, and a leaderboard that silently sorts the worst team to the
       * top is the kind of bug nobody reports because they assume they read
       * it wrong.
       *
       * countingScores decides how many of a side's scores count on each
       * hole: unset or 0 means all of them (aggregate), 2 means the best two
       * of however many are playing. Aggregate is brutal with mixed
       * handicaps — one blow-up sinks the side — so best-N is what most
       * societies actually play.
       *
       * Points carry the strokes themselves rather than a win, booked to one
       * representative so a side's cumulative total is its score and not its
       * score times its size. winners still marks the side that took the hole
       * outright, which is only ever informational here.
       */
      case "team_stroke": {
        if (!anyNull) {
          const teamMap: Record<number, Player[]> = {};
          players.forEach(p => {
            const t = playerTeam(p, players, ta);
            if (!teamMap[t]) teamMap[t] = [];
            teamMap[t].push(p);
          });
          const teamNums = Object.keys(teamMap).map(Number).sort();

          const counting = Math.max(0, Number(options.countingScores) || 0);
          const teamTotal: Record<number, number> = {};
          teamNums.forEach(t => {
            const sorted = teamMap[t].map(p => playScores[p.id]!).sort((a, b) => a - b);
            // 0 or a number at least the side's size means every score counts
            const take = counting > 0 ? Math.min(counting, sorted.length) : sorted.length;
            teamTotal[t] = sorted.slice(0, take).reduce((acc, v) => acc + v, 0);
          });

          teamNums.forEach(t => {
            holeResult.points[teamMap[t][0].id] = teamTotal[t];
          });

          const low = Math.min(...Object.values(teamTotal));
          const best = teamNums.filter(t => teamTotal[t] === low);
          if (best.length === 1) holeResult.winners = teamMap[best[0]].map(p => p.id);
          else holeResult.note = "Tie";
        }
        break;
      }

      case "skins": {
        // Outright low score wins the hole. A tie carries the skin forward, so
        // a halved hole makes the next one worth more.
        if (!anyNull && players.length >= 2) {
          const sorted = [...players].sort((a, b) => playScores[a.id]! - playScores[b.id]!);
          const lowest = playScores[sorted[0].id]!;
          const outright = players.filter(p => playScores[p.id] === lowest);
          const atStake = skinValue + carried;

          if (outright.length === 1) {
            holeResult.points[outright[0].id] = atStake;
            holeResult.winners = [outright[0].id];
            holeResult.note = carried > 0 ? `Won ${atStake} skins` : undefined;
            carried = 0;
          } else if (carryOver) {
            carried = atStake;
            holeResult.note = `Halved · ${atStake} carried`;
          } else {
            holeResult.note = "Halved";
          }
        }
        break;
      }

      case "quota": {
        /**
         * Each player has a target — 36 minus their course handicap — and
         * scores Stableford points off the GROSS score, no strokes given.
         * The handicap is spent entirely on the target, which is what makes
         * quota work across a wide spread of abilities without anyone
         * tracking who gets a shot where.
         *
         * Per hole this awards the points; the target is subtracted at the
         * end by quotaTarget(), since a quota is a round-level result.
         */
        const qScale = options.stablefordPoints ?? STABLEFORD_QUOTA;
        let qBest = -Infinity;
        players.forEach(p => {
          const g = grossScores[p.id]?.[h] ?? null;
          if (g == null) return;
          const pts = stablefordPointsFor(g - par, qScale);
          holeResult.points[p.id] = pts;
          if (pts > qBest) qBest = pts;
        });
        if (qBest > -Infinity) {
          holeResult.winners = players
            .filter(p => grossScores[p.id]?.[h] != null && holeResult.points[p.id] === qBest)
            .map(p => p.id);
        }
        break;
      }

      case "stableford": {
        // Points against net par, so a blow-up hole costs you one hole's points
        // rather than the whole round.
        const scale = options.modifiedStableford
          ? STABLEFORD_MODIFIED
          : (options.stablefordPoints ?? STABLEFORD_DEFAULT);

        let best = -Infinity;
        players.forEach(p => {
          const play = playScores[p.id];
          if (play == null) return;
          const pts = stablefordPointsFor(play - par, scale);
          holeResult.points[p.id] = pts;
          if (pts > best) best = pts;
        });
        if (best > -Infinity) {
          holeResult.winners = players
            .filter(p => playScores[p.id] != null && holeResult.points[p.id] === best)
            .map(p => p.id);
        }
        break;
      }

      case "solo_ghost": {
        // You against a past round. The ghost has no handicap applied — it is
        // your own score on the same course, so gross against gross is fair.
        const me = players[0];
        const mine = me ? grossScores[me.id]?.[h] ?? null : null;
        const ghost = options.ghostScores?.[h] ?? null;
        if (me && mine != null && ghost != null) {
          if (mine < ghost) {
            holeResult.points[me.id] = 1;
            holeResult.winners = [me.id];
            holeResult.note = `Beat ghost by ${ghost - mine}`;
          } else if (mine > ghost) {
            holeResult.points[me.id] = -1;
            holeResult.note = `Ghost by ${mine - ghost}`;
          } else {
            holeResult.note = "Halved";
          }
        }
        break;
      }

      case "solo_none": {
        // Just keeping score. No points, no comparison.
        break;
      }

      case "match_play_indiv": {
        // Individual match play: each player vs every other; winner of most matchups earns the hole
        // Simpler: low score wins the hole point (same as high_low but named match play)
        if (!anyNull && players.length >= 2) {
          const sorted = [...players].sort((a, b) => playScores[a.id]! - playScores[b.id]!);
          const lowest = playScores[sorted[0].id]!;
          const second = playScores[sorted[1].id]!;
          if (lowest < second) {
            holeResult.points[sorted[0].id] = 1;
            holeResult.winners = [sorted[0].id];
          } else {
            // Tie between lowest scorers
            holeResult.note = "Tie";
          }
        }
        break;
      }

      case "best_ball_pairs": {
        if (!anyNull) {
          const team1 = players.filter(p => playerTeam(p, players, ta) === 1);
          const team2 = players.filter(p => playerTeam(p, players, ta) === 2);
          const t1Scores = team1.map(p => playScores[p.id]!).sort((a,b)=>a-b);
          const t2Scores = team2.map(p => playScores[p.id]!).sort((a,b)=>a-b);
          let winner: Player[] | null = null;
          if (t1Scores[0] < t2Scores[0]) {
            winner = team1;
          } else if (t2Scores[0] < t1Scores[0]) {
            winner = team2;
          } else {
            if (options.pairsTiebreaker && t1Scores[1] != null && t2Scores[1] != null) {
              if (t1Scores[1] < t2Scores[1]) winner = team1;
              else if (t2Scores[1] < t1Scores[1]) winner = team2;
            }
          }
          const bbPts = options.ptsPerHole ?? 1;
          if (winner) {
            // Award pts to representative player only — team total shown as sum, so 1 rep = correct total
            holeResult.points[winner[0].id] = bbPts;
            holeResult.winners = winner.map(p => p.id);
          } else {
            holeResult.note = "Tie";
          }
        }
        break;
      }

      case "high_low": {
        if (!anyNull && players.length >= 2) {
          const pts = options.ptsPerHole ?? 1;
          const sorted = [...players].sort((a, b) => playScores[a.id]! - playScores[b.id]!);
          const lowestPlay = playScores[sorted[0].id]!;
          const highestPlay = playScores[sorted[sorted.length - 1].id]!;
          if (lowestPlay < highestPlay) {
            holeResult.points[sorted[0].id] = pts;
            holeResult.points[sorted[sorted.length - 1].id] = 0;
            holeResult.winners = [sorted[0].id];
          }
        }
        break;
      }

      case "high_low_pairs": {
        if (!anyNull) {
          const pts = options.ptsPerHole ?? 1;
          const team1 = players.filter(p => playerTeam(p, players, ta) === 1);
          const team2 = players.filter(p => playerTeam(p, players, ta) === 2);
          if (team1.length >= 2 && team2.length >= 2) {
            const t1Sorted = [...team1].sort((a,b)=>playScores[a.id]!-playScores[b.id]!);
            const t2Sorted = [...team2].sort((a,b)=>playScores[a.id]!-playScores[b.id]!);

            // Determine low match winner (0=tie, 1=team1, 2=team2)
            let lowWinner = 0;
            if (playScores[t1Sorted[0].id]! < playScores[t2Sorted[0].id]!) {
              lowWinner = 1;
            } else if (playScores[t2Sorted[0].id]! < playScores[t1Sorted[0].id]!) {
              lowWinner = 2;
            } else if (options.secondScoreTiebreaker) {
              if (playScores[t1Sorted[1].id]! < playScores[t2Sorted[1].id]!) lowWinner = 1;
              else if (playScores[t2Sorted[1].id]! < playScores[t1Sorted[1].id]!) lowWinner = 2;
            }

            // Determine high match winner
            let highWinner = 0;
            if (playScores[t1Sorted[1].id]! < playScores[t2Sorted[1].id]!) {
              highWinner = 1;
            } else if (playScores[t2Sorted[1].id]! < playScores[t1Sorted[1].id]!) {
              highWinner = 2;
            }

            const t1Wins = (lowWinner === 1 ? 1 : 0) + (highWinner === 1 ? 1 : 0);
            const t2Wins = (lowWinner === 2 ? 1 : 0) + (highWinner === 2 ? 1 : 0);

            // Split (1-1): offset to zero — push, no points awarded
            if (t1Wins === 1 && t2Wins === 1) {
              holeResult.note = "Push";
              // No points awarded — hole cancels out
            } else if (t1Wins > t2Wins) {
              // Team 1 wins the hole — award pts to rep player
              holeResult.points[t1Sorted[0].id] = pts;
              holeResult.winners = team1.map(p => p.id);
            } else if (t2Wins > t1Wins) {
              // Team 2 wins the hole
              holeResult.points[t2Sorted[0].id] = pts;
              holeResult.winners = team2.map(p => p.id);
            } else {
              // Full tie (0-0)
              holeResult.note = "Tie";
            }
          }
        }
        break;
      }

      case "niners": {
        if (!anyNull && players.length >= 3) {
          const sorted = [...players.slice(0,3)].sort((a, b) => playScores[a.id]! - playScores[b.id]!);
          const [a, b, c] = sorted.map(p => playScores[p.id]!);
          if (a === b && b === c) {
            sorted.forEach(p => { holeResult.points[p.id] = 3; });
            holeResult.note = "Tie – 3 pts each";
          } else if (a === b) {
            holeResult.points[sorted[0].id] = 4;
            holeResult.points[sorted[1].id] = 4;
            holeResult.points[sorted[2].id] = 1;
            holeResult.winners = [sorted[0].id, sorted[1].id];
          } else if (b === c) {
            holeResult.points[sorted[0].id] = 5;
            holeResult.points[sorted[1].id] = 2;
            holeResult.points[sorted[2].id] = 2;
            holeResult.winners = [sorted[0].id];
          } else {
            holeResult.points[sorted[0].id] = 5;
            holeResult.points[sorted[1].id] = 3;
            holeResult.points[sorted[2].id] = 1;
            holeResult.winners = [sorted[0].id];
          }
        }
        break;
      }

      case "twelves": {
        if (!anyNull && players.length >= 4) {
          const distribution = [5, 3, 2, 1];
          const sorted = [...players].sort((a, b) => playScores[a.id]! - playScores[b.id]!);
          let i = 0;
          while (i < 4) {
            const currentScore = playScores[sorted[i].id]!;
            const tiedGroup: Player[] = [sorted[i]];
            let j = i + 1;
            while (j < 4 && playScores[sorted[j].id]! === currentScore) {
              tiedGroup.push(sorted[j]);
              j++;
            }
            const groupPts = distribution.slice(i, j).reduce((s, p) => s + p, 0) / tiedGroup.length;
            tiedGroup.forEach(p => { holeResult.points[p.id] = Math.round(groupPts); });
            i = j;
          }
          const maxPts = Math.max(...Object.values(holeResult.points));
          holeResult.winners = players.filter(p => holeResult.points[p.id] === maxPts).map(p => p.id);
        }
        break;
      }
    }

    results.push(holeResult);
  }

  return results;
}

// Compute cumulative totals across holes
/**
 * True for the formats where the LOWEST total wins.
 *
 * Every other game here accumulates points, so each ranking display sorts
 * descending and nobody had to think about it. Stroke play accumulates
 * strokes, and a leaderboard that sorts those descending puts the worst side
 * on top — which reads as a plausible result rather than an obvious bug, so
 * it would go unreported. Anything that sorts or picks a leader must ask this
 * rather than assume.
 */
export function lowerWins(gameType: GameType | string): boolean {
  return gameType === "team_stroke";
}

/** Rank entries for any format, respecting lowerWins. */
export function rankByTotal<T>(
  items: T[], total: (t: T) => number, gameType: GameType | string,
): T[] {
  const dir = lowerWins(gameType) ? 1 : -1;
  return [...items].sort((a, b) => dir * (total(a) - total(b)));
}

export function cumulativeTotals(holeResults: HoleResult[], players: Player[]): Record<number, number> {
  const totals: Record<number, number> = {};
  players.forEach(p => { totals[p.id] = 0; });
  holeResults.forEach(hr => {
    players.forEach(p => {
      totals[p.id] = (totals[p.id] || 0) + (hr.points[p.id] || 0);
    });
  });
  return totals;
}

// Score label relative to par
export function scoreToPar(strokes: number | null, par: number): string {
  if (strokes == null) return "-";
  const diff = strokes - par;
  if (diff <= -2) return "Eagle";
  if (diff === -1) return "Birdie";
  if (diff === 0) return "Par";
  if (diff === 1) return "Bogey";
  if (diff === 2) return "Double";
  return `+${diff}`;
}

export function scoreCssClass(strokes: number | null, par: number): string {
  if (strokes == null) return "";
  const diff = strokes - par;
  if (diff <= -2) return "score-eagle";
  if (diff === -1) return "score-birdie";
  if (diff === 0) return "score-par";
  if (diff === 1) return "score-bogey";
  if (diff === 2) return "score-double";
  return "score-worse";
}

/**
 * Metadata for the game picker: label, player range, and a one-line summary.
 * Keeping it here means the UI never has to hardcode which games exist.
 */
export const GAME_META: Record<GameType, {
  label: string; min: number; max: number; blurb: string;
}> = {
  best_ball:        { label: "Best Ball", min: 2, max: 4,
                      blurb: "Teams; the lowest score on each side wins the hole." },
  best_ball_pairs:  { label: "Best Ball (Pairs)", min: 4, max: 4,
                      blurb: "Two pairs, best ball each, with an optional second-score tiebreak." },
  high_low:         { label: "High-Low", min: 2, max: 4,
                      blurb: "Points for both the best and the worst score on each side." },
  high_low_pairs:   { label: "High-Low (Pairs)", min: 4, max: 4,
                      blurb: "High-Low played as two fixed pairs." },
  match_play:       { label: "Match Play", min: 2, max: 4,
                      blurb: "Hole by hole; most holes won takes the match." },
  match_play_indiv: { label: "Match Play (Individual)", min: 2, max: 4,
                      blurb: "Every player for themselves; low score takes the hole." },
  niners:           { label: "Niners", min: 3, max: 3,
                      blurb: "Nine points split across each hole between three players." },
  twelves:          { label: "Twelves", min: 4, max: 4,
                      blurb: "Twelve points split across each hole between four players." },
  skins:            { label: "Skins", min: 2, max: 4,
                      blurb: "Outright low score wins the hole; ties carry the skin forward." },
  stableford:       { label: "Stableford", min: 1, max: 4,
                      blurb: "Points against net par, so one bad hole costs less." },
  // Record<GameType, …> requires every key, and this one was missing: tsc
  // flags it, esbuild does not, so the build stayed green while the type was
  // a lie. Nothing reads GAME_META today — NewRound and Scorecard each carry
  // their own GAME_DEFS — but an incomplete map is a trap for whatever does.
  quota:            { label: "Quota", min: 1, max: 8,
                      blurb: "Beat your own target of 36 minus your course handicap, scored gross." },
  solo_ghost:       { label: "Vs. Previous Round", min: 1, max: 1,
                      blurb: "Play against your own past round on this course." },
  solo_none:        { label: "Just Scoring", min: 1, max: 1,
                      blurb: "No game — track strokes and putts only." },
};

/** Games playable with a given number of players. */
export function gamesForPlayerCount(n: number): GameType[] {
  return (Object.keys(GAME_META) as GameType[])
    .filter(g => n >= GAME_META[g].min && n <= GAME_META[g].max);
}
