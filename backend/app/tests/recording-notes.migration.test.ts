import { expect } from "@std/expect";
import { ObjectId } from "mongodb";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { AUTO_NOTES, RECORDING_TEMPLATES } from "@/lib/jobs/recording-notes.ts";
import { AUTO_NOTES_V1 } from "@/lib/jobs/recording-templates-v1.ts";
import {
  down as restoreV2,
  up as upgradeV3,
} from "#/migrations/0103_recording_auto_v3.ts";
import { down, up } from "#/migrations/0099_recording_notes.ts";
import {
  AUTO_NOTES_V2_TEXT,
  down as restore,
  up as compact,
} from "#/migrations/0102_compact_recording_notes.ts";

const server = new ObjectId("000000000000000000000000");

Deno.test(
  "upgrade the stock recording prompt once and restore only our own selection",
  withFixtures(["Mongo"], async ({ db }) => {
    const prompts = db.collection("prompts");
    const configs = db.collection("configs");
    const { insertedId } = await prompts.insertOne({
      name: "2-3 Paragraph Summary",
      text:
        "Provide a brief 2-3 paragraph summary of the main topics discussed in this conversation. Focus on the key things mentioned. Be concise and clear.\n",
    });
    await configs.insertOne({
      _id: server,
      prompts: { summarization_system: insertedId },
    });
    const selected = async () =>
      (await configs.findOne({ _id: server }))?.prompts.summarization_system;
    await up(db);
    await up(db);
    expect(await prompts.countDocuments({})).toBe(
      1 + RECORDING_TEMPLATES.length,
    );
    const auto = await prompts.findOne({ name: AUTO_NOTES.name });
    expect(await selected()).toEqual(auto?._id);
    await down(db);
    expect(await selected()).toEqual(insertedId);
    await up(db);
    const custom = new ObjectId();
    await configs.updateOne({ _id: server }, {
      $set: { "prompts.summarization_system": custom },
    });
    await down(db);
    expect(await selected()).toEqual(custom);
  }),
);

Deno.test(
  "recording templates leave edited prompts and custom defaults intact",
  withFixtures(["Mongo"], async ({ db }) => {
    const prompts = db.collection("prompts");
    const configs = db.collection("configs");
    const { insertedId } = await prompts.insertOne({
      name: "2-3 Paragraph Summary",
      text: "My instructions",
    });
    await configs.insertOne({
      _id: server,
      prompts: { summarization_system: insertedId },
    });
    await up(db);
    await prompts.updateOne({ name: AUTO_NOTES.name }, {
      $set: { text: "My new style" },
    });
    await up(db);
    expect((await prompts.findOne({ name: AUTO_NOTES.name }))?.text).toBe(
      "My new style",
    );
    expect(
      (await configs.findOne({ _id: server }))?.prompts.summarization_system,
    ).toEqual(insertedId);
  }),
);

Deno.test(
  "compact Auto upgrades in place and preserves changes on rerun and rollback",
  withFixtures(["Mongo"], async ({ db }) => {
    const prompts = db.collection("prompts");
    await up(db);
    const original = await prompts.findOne({ name: AUTO_NOTES.name });
    expect(original?.text).toBe(AUTO_NOTES_V1.text);
    const id = original!._id;
    const current = () => prompts.findOne({ _id: id });
    const other = await prompts.find({ _id: { $ne: id } }).toArray();
    await prompts.updateOne({ _id: id }, { $set: { description: "My notes" } });
    await compact(db);
    const upgraded = await current();
    expect(upgraded?.text).toBe(AUTO_NOTES_V2_TEXT);
    expect(upgraded?.description).toBe("My notes");
    await compact(db);
    expect(await current()).toEqual(upgraded);
    await restore(db);
    expect((await current())?.text).toBe(AUTO_NOTES_V1.text);
    await prompts.updateOne({ _id: id }, { $set: { text: "My own template" } });
    await compact(db);
    await restore(db);
    expect((await current())?.text).toBe("My own template");
    expect(await prompts.find({ _id: { $ne: id } }).toArray()).toEqual(other);
  }),
);

Deno.test(
  "Auto V3 follows an installed V2 and keeps selection on rollback",
  withFixtures(["Mongo"], async ({ db }) => {
    const prompts = db.collection("prompts");
    const configs = db.collection("configs");
    const { insertedId: oldId } = await prompts.insertOne({
      name: "2-3 Paragraph Summary",
      text:
        "Provide a brief 2-3 paragraph summary of the main topics discussed in this conversation. Focus on the key points and outcomes. Be concise and clear.",
    });
    await configs.insertOne({
      _id: server,
      prompts: { summarization_system: oldId },
    });
    await up(db);
    await compact(db);
    const selected = async () =>
      (await configs.findOne({ _id: server }))?.prompts.summarization_system;
    const id = await selected();
    const current = () => prompts.findOne({ _id: id });
    expect((await current())?.text).toBe(AUTO_NOTES_V2_TEXT);
    await upgradeV3(db);
    const changed = await current();
    expect(changed?.text).toBe(AUTO_NOTES.text);
    expect(await selected()).toEqual(id);
    await upgradeV3(db);
    expect(await current()).toEqual(changed);
    await restoreV2(db);
    expect((await current())?.text).toBe(AUTO_NOTES_V2_TEXT);
    await restore(db);
    await down(db);
    expect(await selected()).toEqual(oldId);
  }),
);

Deno.test(
  "Auto V3 skips edited, renamed and missing prompts in either direction",
  withFixtures(["Mongo"], async ({ db }) => {
    const prompts = db.collection("prompts");
    await upgradeV3(db);
    expect(await prompts.countDocuments()).toBe(0);
    const { insertedId: id } = await prompts.insertOne({
      name: AUTO_NOTES.name,
      text: AUTO_NOTES_V2_TEXT + " user edit",
    });
    const current = () => prompts.findOne({ _id: id });
    await upgradeV3(db);
    expect((await current())?.text).toBe(AUTO_NOTES_V2_TEXT + " user edit");
    await prompts.updateOne({ _id: id }, {
      $set: { name: "Renamed", text: AUTO_NOTES_V2_TEXT },
    });
    await upgradeV3(db);
    expect((await current())?.text).toBe(AUTO_NOTES_V2_TEXT);
    await prompts.updateOne({ _id: id }, {
      $set: { name: AUTO_NOTES.name, text: AUTO_NOTES.text + " edited" },
    });
    await restoreV2(db);
    expect((await current())?.text).toBe(AUTO_NOTES.text + " edited");
  }),
);
