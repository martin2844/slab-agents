import "server-only";
import { randomUUID } from "node:crypto";
import { db, now } from "@/lib/db/database";

export type WhatsAppReferenceImage = {
  id: string;
  automationId: string;
  name: string;
  whenToUse: string;
  mimetype: string;
  size: number;
  createdAt: string;
  updatedAt: string;
};
type Row = {
  id: string;
  automation_id: string;
  name: string;
  when_to_use: string;
  mimetype: string;
  size: number;
  created_at: string;
  updated_at: string;
};
const columns =
  "id,automation_id,name,when_to_use,mimetype,size,created_at,updated_at";
function map(row: Row): WhatsAppReferenceImage {
  return {
    id: row.id,
    automationId: row.automation_id,
    name: row.name,
    whenToUse: row.when_to_use,
    mimetype: row.mimetype,
    size: row.size,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const whatsappReferenceImageRepository = {
  list(automationId: string) {
    return (
      db
        .prepare(
          `SELECT ${columns} FROM whatsapp_reference_images WHERE automation_id=? ORDER BY created_at,id`,
        )
        .all(automationId) as Row[]
    ).map(map);
  },
  get(id: string) {
    const row = db
      .prepare(`SELECT ${columns} FROM whatsapp_reference_images WHERE id=?`)
      .get(id) as Row | undefined;
    return row ? map(row) : null;
  },
  file(id: string) {
    const row = db
      .prepare(
        "SELECT mimetype,data,name FROM whatsapp_reference_images WHERE id=?",
      )
      .get(id) as { mimetype: string; data: Buffer; name: string } | undefined;
    return row ?? null;
  },
  count(automationId: string) {
    return (
      db
        .prepare(
          "SELECT count(*) n FROM whatsapp_reference_images WHERE automation_id=?",
        )
        .get(automationId) as { n: number }
    ).n;
  },
  create(input: {
    automationId: string;
    name: string;
    whenToUse: string;
    mimetype: string;
    data: Buffer;
  }) {
    const id = randomUUID();
    const timestamp = now();
    db.prepare(
      `INSERT INTO whatsapp_reference_images
      (id,automation_id,name,when_to_use,mimetype,data,size,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(
      id,
      input.automationId,
      input.name,
      input.whenToUse,
      input.mimetype,
      input.data,
      input.data.length,
      timestamp,
      timestamp,
    );
    return whatsappReferenceImageRepository.get(id)!;
  },
  update(id: string, input: { name: string; whenToUse: string }) {
    db.prepare(
      "UPDATE whatsapp_reference_images SET name=?,when_to_use=?,updated_at=? WHERE id=?",
    ).run(input.name, input.whenToUse, now(), id);
    return whatsappReferenceImageRepository.get(id);
  },
  delete(id: string) {
    return (
      db.prepare("DELETE FROM whatsapp_reference_images WHERE id=?").run(id)
        .changes > 0
    );
  },
};
