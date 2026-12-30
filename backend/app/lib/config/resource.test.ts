import { expect } from "@std/expect";
import { Auth } from "@/lib/auth/core.server.ts";
import { withFixtures } from "@/tests/fixtures.server.ts";
import { stub } from "@std/testing/mock";
import { ConfigResource, getConfigResource as getConfigResourceFn } from "@/lib/config/resource.server.ts";
import { ServerConfig } from "@myceliasdk/config.ts";

async function getConfigResource(auth: Auth) {
  return getConfigResourceFn(auth);
}

Deno.test(
  "config resource is registered",
  withFixtures(["Admin", "Mongo"], async (admin: Auth) => {
    const resource = await getConfigResource(admin);
    expect(resource).toBeDefined();
  }),
);

Deno.test(
  "get config returns merged values when DB is empty (schema defaults + config.yml)",
  withFixtures(["Admin", "Mongo"], async (admin: Auth) => {
    const configResource = await getConfigResource(admin);

    const result = await configResource({
      action: "get",
    }) as ServerConfig;

    // When DB is empty, config.yml values take precedence over schema defaults
    expect(result).toBeDefined();
    expect(result.features).toBeDefined();
  }),
);

Deno.test(
  "update and get config",
  withFixtures(["Admin", "Mongo"], async (admin: Auth) => {
    const configResource = await getConfigResource(admin);

    const newConfig = {
      inference: {
        baseUrl: "https://api.bigbrother.com",
        apiKey: "sk-test",
      },
      features: {
        enable_speaker_identification: true,
      },
      workers: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await configResource({
      action: "update",
      config: newConfig,
    });

    const result = await configResource({
      action: "get",
    }) as ServerConfig;

    expect(result.features.enable_speaker_identification).toBe(true);
    expect(result.inference?.baseUrl).toBe("https://api.bigbrother.com");
  }),
);

Deno.test(
  "patch config",
  withFixtures(["Admin", "Mongo"], async (admin: Auth) => {
    const configResource = await getConfigResource(admin);

    await configResource({
      action: "patch",
      path: "features",
      updates: {
        enable_speaker_identification: true,
      },
    });

    const result = await configResource({
      action: "get",
      path: "features.enable_speaker_identification",
    });

    expect(result).toBe(true);
  }),
);

Deno.test(
  "diarization mode patches preserve worker pause and concurrency",
  withFixtures(["Admin", "Mongo"], async (admin: Auth) => {
    const resource = await getConfigResource(admin);
    const worker = { concurrency: 3, paused: true };
    await resource({
      action: "patch",
      path: "workers.diarization",
      updates: worker,
    });
    for (const mode of ["eco", "turbo", "auto"]) {
      await resource({ action: "patch", updates: { diarizationMode: mode } });
      expect(await resource({ action: "get" })).toMatchObject({
        diarizationMode: mode,
        workers: { diarization: worker },
      });
    }
    await expect(
      resource({ action: "patch", updates: { diarizationMode: "invalid" } }),
    ).rejects.toThrow();
  }),
);

Deno.test(
  "an unrelated patch based on a stale read preserves the last mode",
  withFixtures(["Admin", "Mongo"], async (admin: Auth) => {
    const config = await getConfigResource(admin);
    await config({ action: "patch", path: "workers.diarization", updates: { paused: true } });
    await config({ action: "patch", updates: { diarizationMode: "eco" } });
    const before = await config({ action: "get" }) as ServerConfig;
    await config({ action: "patch", updates: { diarizationMode: "turbo" } });
    // Both concurrent requests read the configuration before the pause.
    before.workers.diarization.paused = false;

    // Simulate a concurrent patch which read Eco just before Turbo committed.
    const pending = new ConfigResource();
    using _stale = stub(
      pending as unknown as { getResolvedConfig(): Promise<ServerConfig> },
      "getResolvedConfig",
      () => Promise.resolve(structuredClone(before)),
    );
    await config({ action: "patch", path: "workers.diarization", updates: {
      paused: true,
      routingContext: { sourceId: "selected" },
    } });
    await pending.use({ action: "patch", path: "workers.transcription", updates: {
      concurrency: 3,
    } }, admin);
    expect(await config({ action: "get" })).toMatchObject({
      workers: { diarization: { paused: true }, transcription: { concurrency: 3 } },
    });
    await pending.use({ action: "patch", path: "features", updates: {
      enable_speaker_identification: true,
    } }, admin);
    await pending.use({ action: "patch", updates: {
      workers: { diarization: { concurrency: 2 } },
    } }, admin);
    await pending.use({ action: "patch", path: "workers.diarization.routingContext", updates: {
      providerProfileId: "custom",
    } }, admin);
    expect(await config({ action: "get" })).toMatchObject({
      diarizationMode: "turbo",
      features: { enable_speaker_identification: true },
      workers: {
        diarization: {
          concurrency: 2,
          paused: true,
          routingContext: { sourceId: "selected", providerProfileId: "custom" },
        },
        transcription: { concurrency: 3 },
      },
    });
  }),
);

Deno.test(
  "patch config with nested path",
  withFixtures(["Admin", "Mongo"], async (admin: Auth) => {
    const configResource = await getConfigResource(admin);

    await configResource({
      action: "patch",
      path: "inference",
      updates: {
        baseUrl: "https://api.bigbrother.com",
        apiKey: "sk-patch",
      },
    });

    const result = await configResource({
      action: "get",
    }) as ServerConfig;

    expect(result.inference?.apiKey).toBe("sk-patch");
    expect(result.inference?.baseUrl).toBe("https://api.bigbrother.com");
  }),
);
