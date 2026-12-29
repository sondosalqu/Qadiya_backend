import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";

/* prisma/schema.prisma must say what the database does (database/QADIYA_migration_v4.10.1.sql and v4.10.2.sql),
   so a Prisma diff never proposes to undo them. The database itself is checked by
   tests/api/knowledge-clue-cascade.test.ts and tests/api/interview-delete-integrity.test.ts. */

const schema = readFileSync(new URL("../../prisma/schema.prisma", import.meta.url), "utf8");
const relationLine = (needle: string) => {
  const lines = schema.split(/\r?\n/).filter((l) => l.includes("@relation(") && l.includes(needle));
  expect(lines, needle).toHaveLength(1);
  return lines[0];
};

describe("foreign keys in prisma/schema.prisma", () => {
  it("v4.10.1: character_knowledge.reveal_clue_id → clues is ON DELETE CASCADE (an on_confront fact goes with its clue)", () => {
    const line = relationLine('map: "fk_knowledge_clue"');
    expect(line).toMatch(/fields: \[reveal_clue_id\], references: \[clue_id\]/);
    expect(line).toMatch(/onDelete: Cascade/);
  });

  it.each([
    ["progress_revealed_facts.message_id", "fields: [message_id], references: [message_id]"],
    ["interview_messages.confront_finding_id", 'map: "fk_msg_confront_finding"'],
    ["findings.src_message_id", '"findings_src_message_idTointerview_messages", fields: [src_message_id]'],
  ])("v4.10.2: %s stays onDelete: NoAction (DEFERRABLE INITIALLY DEFERRED is set by the SQL file only)", (_name, needle) => {
    const line = relationLine(needle);
    expect(line).toMatch(/onDelete: NoAction/);
    expect(line).toMatch(/DEFERRABLE INITIALLY DEFERRED/);
  });
});
