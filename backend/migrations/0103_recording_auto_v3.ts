import type { Db } from "mongodb";
import { AUTO_NOTES_V3 } from "@/lib/jobs/recording-auto-v3.ts";
import { AUTO_NOTES_V2_TEXT } from "./0102_compact_recording_notes.ts";

async function replaceStockText(db: Db, from: string, to: string) {
  await db.collection("prompts").updateOne(
    { name: AUTO_NOTES_V3.name, text: from },
    { $set: { text: to, updatedAt: new Date() } },
  );
}

export async function up(db: Db) {
  await replaceStockText(db, AUTO_NOTES_V2_TEXT, AUTO_NOTES_V3.text);
}

export async function down(db: Db) {
  await replaceStockText(db, AUTO_NOTES_V3.text, AUTO_NOTES_V2_TEXT);
}
