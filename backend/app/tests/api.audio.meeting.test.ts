import { expect } from "@std/expect";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { ObjectId } from "mongodb";
import { strFromU8, unzipSync } from "fflate";
import { apiAudioWavHandler } from "@/routes/api.audio.wav.ts";
import { meetingHandler } from "@/routes/api.audio.meeting.ts";
import { withFixtures } from "@/tests/fixtures.server.ts";

Deno.test(
  "Meeting ZIP uses only speech from the actual source of each clip",
  withFixtures(
    ["AdminAuthHeaders", "Mongo"],
    async (headers: HeadersInit, { db }) => {
      const app = express();
      app.use(express.json());
      app.get("/api/audio/wav", apiAudioWavHandler);
      app.post(
        "/api/audio/meeting",
        (req: Request, res: Response, next: NextFunction) => {
          meetingHandler(req, res).catch((err) => {
            if (err instanceof globalThis.Response) res.sendStatus(err.status);
            else next(err);
          });
        },
      );
      const server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      try {
        const a = new ObjectId(), b = new ObjectId();
        const epoch = Date.UTC(2026, 0, 1);
        const at = (ms: number) => new Date(epoch + ms);
        const tone = await new Deno.Command("ffmpeg", {
          args: [
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=duration=1",
            "-c:a",
            "libopus",
            "-f",
            "opus",
            "pipe:1",
          ],
        }).output();
        expect(tone.success).toBe(true);
        await db.collection("source_files").insertMany([
          { _id: a, start: at(0), duration: 30, path: "/fixture/one" },
          { _id: b, start: at(20000), duration: 1, path: "/fixture/two" },
        ]);
        await db.collection("audio_chunks").insertMany([
          { original_id: a, start: at(0), data: tone.stdout },
          { original_id: b, start: at(20000), data: tone.stdout },
        ]);
        await db.collection("transcriptions").insertMany([
          { original: a, start: at(0), end: at(1000), text: "First" },
          { original: b, start: at(20000), end: at(21000), text: "Second" },
          {
            original: a,
            start: at(20000),
            end: at(20900),
            text: "Wrong source",
          },
          { start: at(20100), end: at(20800), text: "Unattributed" },
        ]);
        const port = (server.address() as { port: number }).port;
        const call = (
          action: string,
          revision?: string,
          continuous = false,
          originalId?: string,
        ) => {
          const h = new Headers(headers);
          h.set("Content-Type", "application/json");
          h.set("Connection", "close");
          return fetch(`http://127.0.0.1:${port}/api/audio/meeting`, {
            method: "POST",
            headers: h,
            body: JSON.stringify({
              action,
              revision,
              recap: "Reviewed",
              originalId,
              ranges: continuous ? [{ start: epoch, end: epoch + 3000 }] : [
                { start: epoch, end: epoch + 1000 },
                { start: epoch + 20000, end: epoch + 21000 },
              ],
            }),
          });
        };
        const anonymous = await fetch(
          `http://127.0.0.1:${port}/api/audio/meeting`,
          {
            method: "POST",
            headers: { Connection: "close" },
          },
        );
        await anonymous.body?.cancel();
        expect([401, 403]).toContain(anonymous.status);
        const preview = await (await call("preview")).json();
        const response = await call("zip", preview.revision);
        expect(response.status).toBe(200);
        const bytes = new Uint8Array(await response.arrayBuffer());
        const zip = unzipSync(bytes);

        expect(strFromU8(zip["transcript.txt"])).toBe(
          "[00:00:00] First\n[00:00:01] Second\n",
        );
        expect(strFromU8(zip["transcript.txt"])).toBe(preview.transcript);
        expect(strFromU8(zip["meeting.srt"])).toContain(
          "00:00:01,000 --> 00:00:02,000",
        );
        expect(strFromU8(zip["index.html"])).toContain('data-time="1"');
        expect(strFromU8(zip["recap.txt"])).toBe("Reviewed\n");
        expect(zip["meeting.m4a"].length).toBeGreaterThan(100);
        await db.collection("transcriptions").updateOne({ text: "First" }, {
          $set: { text: "Edited" },
        });
        const stale = await call("zip", preview.revision);
        await stale.body?.cancel();
        expect(stale.status).toBe(409);
        // A short flush without source duration must not overlap the
        // next source or admit a transcript in the intervening silence.
        await db.collection("source_files").updateMany({}, {
          $unset: { duration: "" },
        });
        await db.collection("audio_chunks").updateOne({ original_id: b }, {
          $set: { start: at(2000) },
        });
        await db.collection("transcriptions").insertMany([
          { original: a, start: at(1100), end: at(1400), text: "No audio" },
          { original: b, start: at(2000), end: at(3000), text: "Tail" },
        ]);
        const short = await (await call("preview", undefined, true)).json();
        expect(short.conflict).toBe(false);
        expect(short.gaps).toEqual([{
          start: epoch + 1000,
          end: epoch + 2000,
        }]);
        expect(short.transcript).toBe("[00:00:00] Edited\n[00:00:02] Tail\n");
        const joined = await call("zip", short.revision, true);
        expect(joined.status).toBe(200);
        const archive = unzipSync(new Uint8Array(await joined.arrayBuffer()));
        expect(strFromU8(archive["transcript.txt"])).toBe(short.transcript);
        const h = new Headers(headers);
        h.set("Connection", "close");
        // Metadata for B must remain available even when its bytes are corrupt.
        await db.collection("audio_chunks").updateOne({ original_id: b }, {
          $set: { start: at(0), data: new Uint8Array([0]) },
        });
        const source = a.toHexString().toUpperCase();
        const onlyA = await (await call("preview", undefined, true, source))
          .json();
        expect(onlyA.conflict).toBe(false);
        expect(onlyA.sources.map((item: { id: string }) => item.id).sort())
          .toEqual([String(a), String(b)].sort());
        expect(onlyA.transcript).toBe("[00:00:00] Edited\n");
        const filtered = await call("zip", onlyA.revision, true, source);
        expect(filtered.status).toBe(200);
        const selected = unzipSync(
          new Uint8Array(await filtered.arrayBuffer()),
        );
        expect(strFromU8(selected["transcript.txt"])).toBe(onlyA.transcript);
        expect(selected["meeting.m4a"].length).toBeGreaterThan(100);
        // More chunks than the Mongo default, including overlapping recordings.
        // Dummy bytes must be rejected before any decoder is run.
        await db.collection("audio_chunks").insertMany(
          Array.from(
            { length: 1001 },
            (_, i) => ({
              start: at(40000 + i),
              original_id: b,
              data: new Uint8Array([0]),
            }),
          ),
        );
        const wav = await fetch(
          `http://127.0.0.1:${port}/api/audio/wav?start=${
            +at(40000) / 1000
          }&end=${+at(43000) / 1000}`,
          { headers: h },
        );
        expect(wav.status).toBe(413);
        expect((await wav.json()).error).toContain("1,000 chunks");
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  ),
);
