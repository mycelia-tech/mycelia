/** Whole-clip digital levels in dBFS. Silence has no finite dB value. */
export function measureVoiceSampleSignal(channels: readonly Float32Array[]) {
  let peak = 0, energy = 0, nearLimit = 0, count = 0;
  for (const channel of channels) {
    for (const value of channel) {
      const amplitude = Math.abs(value);
      peak = Math.max(peak, amplitude);
      energy += amplitude * amplitude;
      if (amplitude >= 0.999) nearLimit++;
    }
    count += channel.length;
  }
  if (!count) return null;
  return {
    peakDb: peak ? 20 * Math.log10(peak) : null,
    rmsDb: energy ? 10 * Math.log10(energy / count) : null,
    nearLimitPercent: 100 * nearLimit / count,
  };
}
