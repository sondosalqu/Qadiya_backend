import { prisma } from "../lib/prisma.js";
import type { Prisma } from "../generated/prisma/client.js";

type Db = Prisma.TransactionClient | typeof prisma;
import { hasOpenedContainer } from "./lock.service.js";
import {
  visibleConnections, visibleEvidence, visibleObservations, visiblePersons, visiblePosts, visibleReports,
  visibleStatements, type PlayerScope,
} from "./player-access.service.js";

/* =====================================================================
   Unlock notifications of ONE player in ONE case (Step 3.8).

   The source is progress_unlocks: one row per rule that fired for this player (written by
   scene.service unlockByClue, Mayar's code, and later by the confront step). Nothing else.

     - one notification per revealed ITEM, not per rule: two rules that reveal the same exhibit
       are one notification (id = "evidence:12", stable: the item's own id; the rules of a
       published case never change, and in a draft a deleted rule takes its rows with it);
     - shown only once the item is really visible to this player, with the same rules as the
       Case File: a statement / post with its author, a connection with both people, a file
       inside a container once this player opened the container. Until then it waits, hidden,
       and appears by itself later;
     - never sent: rule ids, the trigger, the clue, the confronted person, anything hidden;
     - the message: the rule's notify_message (checked when the admin wrote it, Step 3.4), else a
       plain one with the kind and the name of the item, which the player can see by then.

   Every query is scoped by the PlayerScope (requirePlayerProgress): another player's rows are
   never read nor changed, whatever ids a request sends.
   ===================================================================== */

export const NOTIFICATION_KINDS = ["person", "evidence", "statement", "report", "observation", "post", "scene", "connection"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
const LIST_LIMIT = 50;

const SCREEN: Record<NotificationKind, string> = {
  person: "PEOPLE", evidence: "EVIDENCE", statement: "CASE_FILE", report: "CASE_FILE", observation: "CASE_FILE",
  post: "SOCIAL_ACTIVITY", scene: "CRIME_SCENE", connection: "PEOPLE",
};
const GENERIC: Record<NotificationKind, string> = {
  person: "A new person was added to People", evidence: "New evidence was added", statement: "A new statement was added to the case file",
  report: "A new report was added to the case file", observation: "A new police observation was added", post: "A new social media post was found",
  scene: "A new crime scene can be inspected", connection: "A new connection between people was found",
};
const TITLE: Record<NotificationKind, string> = {
  person: "New person", evidence: "New evidence", statement: "New statement", report: "New report",
  observation: "New observation", post: "New post", scene: "New crime scene", connection: "New connection",
};

export interface PlayerNotification {
  id: string;                  // "<kind>:<item id>"
  kind: NotificationKind;
  target_id: string;
  title: string;
  message: string;
  unlocked_at: string;
  seen: boolean;
  screen: string;
}

type Row = { rule_id: bigint; unlocked_at: Date; seen: boolean; target: { kind: NotificationKind; id: bigint }; message: string | null };

/** every unlock of this player, with its target */
async function unlockRows(s: PlayerScope, db: Db): Promise<Row[]> {
  const rows = await db.progress_unlocks.findMany({
    where: { progress_id: s.progressId, unlock_rules: { case_id: s.caseId } },
    orderBy: [{ unlocked_at: "asc" }, { rule_id: "asc" }],
    select: {
      rule_id: true, unlocked_at: true, seen: true,
      unlock_rules: { select: {
        notify_message: true, unlock_person_id: true, unlock_evidence_id: true, unlock_statement_id: true, unlock_report_id: true,
        unlock_observation_id: true, unlock_post_id: true, unlock_scene_id: true, unlock_connection_id: true,
      } },
    },
  });
  return rows.map((r) => {
    const u = r.unlock_rules;
    const pairs: [NotificationKind, bigint | null][] = [["person", u.unlock_person_id], ["evidence", u.unlock_evidence_id], ["statement", u.unlock_statement_id],
      ["report", u.unlock_report_id], ["observation", u.unlock_observation_id], ["post", u.unlock_post_id], ["scene", u.unlock_scene_id], ["connection", u.unlock_connection_id]];
    const [kind, id] = pairs.find(([, v]) => v !== null)!;                    // exactly one (CHECK in the schema)
    return { rule_id: r.rule_id, unlocked_at: r.unlocked_at, seen: r.seen, target: { kind, id: id! }, message: u.notify_message };
  });
}

/** the visible ones among these items, with the name the player sees (same rules as the Case File) */
async function visibleNames(s: PlayerScope, ids: Record<NotificationKind, bigint[]>, db: Db): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const put = (kind: NotificationKind, id: bigint, name: string) => out.set(`${kind}:${id}`, name);
  const shown = (kind: NotificationKind) => ids[kind].length > 0;

  if (shown("person"))
    for (const p of await db.persons.findMany({ where: { AND: [visiblePersons(s), { person_id: { in: ids.person } }] }, select: { person_id: true, full_name: true } }))
      put("person", p.person_id, p.full_name);
  if (shown("statement"))
    for (const x of await db.statements.findMany({
      where: { AND: [visibleStatements(s), { statement_id: { in: ids.statement } }, { persons: visiblePersons(s) }] },
      select: { statement_id: true, title: true, persons: { select: { full_name: true } } } }))
      put("statement", x.statement_id, x.title ?? `Statement of ${x.persons.full_name}`);
  if (shown("report"))
    for (const x of await db.police_reports.findMany({ where: { AND: [visibleReports(s), { report_id: { in: ids.report } }] }, select: { report_id: true, title: true } }))
      put("report", x.report_id, x.title);
  if (shown("observation"))
    for (const x of await db.police_observations.findMany({ where: { AND: [visibleObservations(s), { observation_id: { in: ids.observation } }] }, select: { observation_id: true, description: true } }))
      put("observation", x.observation_id, x.description.length > 60 ? `${x.description.slice(0, 57)}…` : x.description);
  if (shown("post"))
    for (const x of await db.social_posts.findMany({
      where: { AND: [visiblePosts(s), { post_id: { in: ids.post } }, { persons: visiblePersons(s) }] },
      select: { post_id: true, persons: { select: { full_name: true } } } }))
      put("post", x.post_id, `Post by ${x.persons.full_name}`);
  if (shown("connection"))
    for (const x of await db.person_connections.findMany({
      where: { AND: [visibleConnections(s), { connection_id: { in: ids.connection } },
        { persons_person_connections_person_a_idTopersons: visiblePersons(s) }, { persons_person_connections_person_b_idTopersons: visiblePersons(s) }] },
      select: { connection_id: true, relation_label: true,
        persons_person_connections_person_a_idTopersons: { select: { full_name: true } }, persons_person_connections_person_b_idTopersons: { select: { full_name: true } } } }))
      put("connection", x.connection_id, `${x.persons_person_connections_person_a_idTopersons.full_name} — ${x.persons_person_connections_person_b_idTopersons.full_name}: ${x.relation_label}`);
  if (shown("scene"))
    for (const x of await db.crime_scenes.findMany({
      where: { case_id: s.caseId, scene_id: { in: ids.scene },
        OR: [{ is_hidden_initially: false }, { unlock_rules: { some: { case_id: s.caseId, progress_unlocks: { some: { progress_id: s.progressId } } } } }] },
      select: { scene_id: true, title: true } }))
      put("scene", x.scene_id, x.title);
  if (shown("evidence")) {
    const ev = await db.evidence_items.findMany({
      where: { AND: [visibleEvidence(s), { evidence_id: { in: ids.evidence } }] },
      select: { evidence_id: true, code: true, title: true, container_clue_id: true },
    });
    // a file inside a container (USB, laptop, diary, CCTV …) counts only once THIS player opened the container
    const opened = new Map<string, boolean>();
    for (const e of ev) {
      if (e.container_clue_id !== null) {
        const k = String(e.container_clue_id);
        if (!opened.has(k)) opened.set(k, await hasOpenedContainer(s.progressId, e.container_clue_id));
        if (!opened.get(k)) continue;
      }
      put("evidence", e.evidence_id, e.code ? `${e.code} ${e.title}` : e.title);
    }
  }
  return out;
}

/** every notification this player may see now (all of them: the count is over all, the list is cut later) */
async function eligible(s: PlayerScope, db: Db = prisma): Promise<{ list: PlayerNotification[]; rules: Map<string, bigint[]> }> {
  const rows = await unlockRows(s, db);
  const ids = Object.fromEntries(NOTIFICATION_KINDS.map((k) => [k, [] as bigint[]])) as Record<NotificationKind, bigint[]>;
  for (const r of rows) if (!ids[r.target.kind].includes(r.target.id)) ids[r.target.kind].push(r.target.id);
  const names = await visibleNames(s, ids, db);

  const byTarget = new Map<string, Row[]>();
  for (const r of rows) {
    const k = `${r.target.kind}:${r.target.id}`;
    if (!names.has(k)) continue;                                     // not visible yet: it waits
    byTarget.set(k, [...(byTarget.get(k) ?? []), r]);
  }
  const list: PlayerNotification[] = [];
  const rules = new Map<string, bigint[]>();
  for (const [k, group] of byTarget) {
    const first = group[0];                                          // rows are ordered: the first unlock of the item
    const name = names.get(k)!;
    list.push({
      id: k, kind: first.target.kind, target_id: String(first.target.id),
      title: TITLE[first.target.kind],
      message: first.message?.trim() || `${GENERIC[first.target.kind]}: ${name}`,
      unlocked_at: first.unlocked_at.toISOString(),
      seen: group.every((r) => r.seen),
      screen: SCREEN[first.target.kind],
    });
    rules.set(k, group.map((r) => r.rule_id));
  }
  list.sort((a, b) => (a.unlocked_at < b.unlocked_at ? 1 : a.unlocked_at > b.unlocked_at ? -1 : a.id < b.id ? 1 : -1));   // newest first
  return { list, rules };
}

export async function listNotifications(s: PlayerScope) {
  const { list } = await eligible(s);
  return { unseen_count: list.filter((n) => !n.seen).length, notifications: list.slice(0, LIST_LIMIT) };
}

/** marks seen only notifications this player can see now; any other id (hidden, another player's,
    another case's, made up) changes nothing */
export async function markSeen(s: PlayerScope, ids: string[]) {
  const { list, rules } = await eligible(s);
  const allowed = new Set(list.map((n) => n.id));
  const ruleIds = [...new Set(ids)].filter((id) => allowed.has(id)).flatMap((id) => rules.get(id) ?? []);
  let marked = 0;
  if (ruleIds.length) {
    const where: Prisma.progress_unlocksWhereInput = { progress_id: s.progressId, rule_id: { in: ruleIds }, seen: false };
    marked = (await prisma.progress_unlocks.updateMany({ where, data: { seen: true } })).count;
  }
  const after = await eligible(s);
  return { marked, unseen_count: after.list.filter((n) => !n.seen).length };
}

/** What a response may say right now about the unlocks it just wrote (finding saved, scene object
    found, confront): the message of each item that these rules revealed FOR THE FIRST TIME and that this
    player can already see, with exactly the rules of listNotifications. An item that stays hidden (a file
    in a container not opened yet, a statement of a hidden person) says nothing now: it appears later in
    GET /notifications. Run it with the transaction that wrote the unlocks, so it sees them. */
export async function messagesForUnlocks(s: PlayerScope, ruleIds: bigint[], db: Db = prisma): Promise<string[]> {
  if (!ruleIds.length) return [];
  const fired = new Set(ruleIds.map(String));
  const { list, rules } = await eligible(s, db);
  return list
    .filter((n) => (rules.get(n.id) ?? []).every((r) => fired.has(String(r))))   // new now, not an item seen before
    .map((n) => n.message);
}
