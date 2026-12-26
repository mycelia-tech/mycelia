import { useEffect, useId, useRef, useState } from "react";
import { apiClient } from "@/lib/api";
import { useAudioPlaybackStore } from "@/stores/audioPlaybackStore";

export const SHORT_CONVERSATION_MS = 60_000;

export function useShortConversationAudio(
  enabled: boolean,
  start: number,
  end: number,
  volume: number,
  rate: number,
) {
  const id = useId();
  const ref = useRef<HTMLAudioElement>(null);
  const [src, setSrc] = useState<string>();
  const [ready, setReady] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const audio = ref.current;
    let url: string | undefined;
    setSrc(undefined);
    setReady(false);
    setPlaying(false);
    setSeconds(0);
    setError(null);
    const query = new URLSearchParams({
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
    });
    void apiClient.fetch(`/api/audio/wav?${query}`, {
      signal: controller.signal,
    }).then((response) => response.blob()).then((blob) => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setSrc(url);
    }).catch(() => {
      if (!controller.signal.aborted) setError("Could not load audio.");
    });
    return () => {
      controller.abort();
      audio?.pause();
      useAudioPlaybackStore.getState().release(id);
      if (url) URL.revokeObjectURL(url);
    };
  }, [enabled, start, end, id]);

  useEffect(() => {
    const audio = ref.current;
    if (!audio) return;
    audio.volume = Math.max(0, Math.min(volume, 1));
    audio.playbackRate = rate;
  }, [enabled, src, volume, rate]);

  function play() {
    const audio = ref.current;
    if (!audio || !ready) return;
    if (audio.ended) audio.currentTime = 0;
    setError(null);
    useAudioPlaybackStore.getState().acquire(id, () => audio.pause());
    void audio.play().catch((failure: unknown) => {
      if (failure instanceof DOMException && failure.name === "AbortError") {
        return;
      }
      console.error("Could not start native conversation audio", failure);
      onPause();
      setError("Could not start audio playback.");
    });
  }

  function onPause() {
    setPlaying(false);
    useAudioPlaybackStore.getState().release(id);
  }

  function seek(date: Date) {
    const audio = ref.current;
    if (!audio || !ready) return;
    audio.currentTime = Math.min(
      audio.duration,
      Math.max(0, (date.getTime() - start) / 1000),
    );
    setSeconds(audio.currentTime);
  }

  function toggle() {
    if (ref.current?.paused) play();
    else ref.current?.pause();
  }

  // The timeline listens on window. Handle Space on document first while
  // this clip owns the page, even after a pause releases the audio store.
  useEffect(() => {
    if (!enabled) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.code !== "Space" || event.repeat ||
        event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement && (target.isContentEditable ||
        target.closest('input, textarea, select, button, [role="button"], audio, video'))) return;
      event.preventDefault();
      toggle();
    };
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  });

  return {
    ready,
    playing,
    seconds,
    error,
    play,
    seek,
    toggle,
    playerProps: {
      ref,
      src,
      preload: "auto" as const,
      onCanPlay: () => setReady(true),
      onPlaying: () => setPlaying(true),
      onPause,
      onEnded: onPause,
      onTimeUpdate: () => setSeconds(ref.current?.currentTime ?? 0),
      onError: () => {
        const failure = ref.current?.error;
        console.error("Conversation audio could not play", failure?.code, failure?.message);
        setReady(false);
        onPause();
        setError(failure?.message.includes("AUDIO_RENDERER_ERROR")
          ? "The browser could not start audio output."
          : "Could not play this audio.");
      },
    },
  };
}
