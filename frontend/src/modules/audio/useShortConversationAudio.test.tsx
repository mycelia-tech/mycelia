import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiClient } from "@/lib/api";
import { useShortConversationAudio } from "./useShortConversationAudio";

function Player() {
  const player = useShortConversationAudio(true, 1_000, 21_000, 1, 1);
  return (
    <>
      <audio {...player.playerProps} data-testid="media" />
      <button type="button" disabled={!player.ready} onClick={player.toggle}>Play</button>
      {player.error && <div role="alert">{player.error}</div>}
    </>
  );
}

describe("short conversation playback", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("preloads a bounded WAV and plays from zero on the first click", async () => {
    const fetchAudio = vi.spyOn(apiClient, "fetch").mockResolvedValue(
      new Response(new Blob(["fixture"], { type: "audio/wav" })),
    );
    const makeUrl = vi.fn(() => "blob:fixture");
    vi.stubGlobal("URL", class extends URL {
      static override createObjectURL = makeUrl;
      static override revokeObjectURL = vi.fn();
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    const play = vi.spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementation(function (this: HTMLMediaElement) {
        expect(this.currentTime).toBe(0);
        return Promise.resolve();
      });
    render(<Player />);
    const audio = screen.getByTestId("media");
    await waitFor(() => expect(audio.getAttribute("src")).toBe("blob:fixture"));
    expect(makeUrl).toHaveBeenCalled();
    expect(fetchAudio.mock.calls[0][0]).toContain("/api/audio/wav?");
    fireEvent.canPlay(audio);
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(play).toHaveBeenCalledTimes(1);
    const globalPlay = vi.fn();
    const previousStream = (e: KeyboardEvent) => { if (!e.defaultPrevented) globalPlay(); };
    globalThis.addEventListener("keydown",previousStream);
    try {
      const paused = vi.spyOn(HTMLMediaElement.prototype, "paused", "get");
      paused.mockReturnValue(false);
      fireEvent.keyDown(document.body, {code:"Space"});
      expect(HTMLMediaElement.prototype.pause).toHaveBeenCalledTimes(1);
      paused.mockReturnValue(true);
      fireEvent.keyDown(document.body, {code:"Space"});
      expect(play).toHaveBeenCalledTimes(2);
      expect(globalPlay).not.toHaveBeenCalled();
    } finally {
      globalThis.removeEventListener("keydown",previousStream);
    }
  });
});
