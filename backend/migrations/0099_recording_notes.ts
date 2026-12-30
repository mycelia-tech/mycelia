import { type Db, ObjectId } from "mongodb";
import {
  AUTO_NOTES_V1,
  RECORDING_TEMPLATES_V1,
} from "@/lib/jobs/recording-templates-v1.ts";

const server = new ObjectId("000000000000000000000000");
const defaultKey = "prompts.summarization_system";

// The YAML seed and migrations 0003 / 0014 shipped two different texts.
// A matching name alone is not enough to replace someone's instructions.
const stockTexts = [
  "Provide a brief 2-3 paragraph summary of the main topics discussed in this conversation. Focus on the key things mentioned. Be concise and clear.",
  "Provide a brief 2-3 paragraph summary of the main topics discussed in this conversation. Focus on the key points and outcomes. Be concise and clear.",
];

export async function up(db: Db) {
  const prompts = db.collection("prompts");
  const configs = db.collection("configs");
  const config = await configs.findOne({ _id: server }, {
    projection: { [defaultKey]: 1 },
  });
  const previousId = config?.prompts?.summarization_system;
  const previous = previousId && await prompts.findOne({
    _id: previousId,
    name: "2-3 Paragraph Summary",
  });
  const stock = typeof previous?.text === "string" &&
    stockTexts.includes(previous.text.trim());
  const now = new Date();
  for (const template of RECORDING_TEMPLATES_V1) {
    await prompts.updateOne({ name: template.name }, {
      $setOnInsert: {
        ...template,
        createdAt: now,
        updatedAt: now,
        ...(stock && template === AUTO_NOTES_V1
          ? { previousRecordingDefault: previousId }
          : {}),
      },
    }, { upsert: true });
  }

  if (!stock) return;
  const auto = await prompts.findOne({
    name: AUTO_NOTES_V1.name,
    text: AUTO_NOTES_V1.text,
    previousRecordingDefault: previousId,
  });
  if (auto) {
    await configs.updateOne(
      { _id: server, [defaultKey]: previousId },
      { $set: { [defaultKey]: auto._id, updatedAt: now } },
    );
  }
}

export async function down(db: Db) {
  // Keep the editable templates and any saved summaries. Restore only the
  // selection we changed, if both prompts still exist and Auto is unedited.
  const prompts = db.collection("prompts");
  const auto = await prompts.findOne({
    name: AUTO_NOTES_V1.name,
    text: AUTO_NOTES_V1.text,
    previousRecordingDefault: { $exists: true },
  });
  if (!auto || !await prompts.findOne({ _id: auto.previousRecordingDefault })) {
    return;
  }
  await db.collection("configs").updateOne(
    { _id: server, [defaultKey]: auto._id },
    {
      $set: {
        [defaultKey]: auto.previousRecordingDefault,
        updatedAt: new Date(),
      },
    },
  );
}
