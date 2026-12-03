/** Seeded task-family cluster bootstrap; the method, seed and count belong to the frozen pack. */
export function familyInterval(
  differences: number[],
  statistics?: { seed: number; samples: number },
) {
  const mean = differences.length ? differences.reduce((a, b) => a + b, 0) / differences.length : 0;
  if (!statistics) {
    const radius = differences.length ? Math.sqrt((2 * Math.log(40)) / differences.length) : 1;
    return { mean, lower95: Math.max(-1, mean - radius), upper95: Math.min(1, mean + radius) };
  }
  if (differences.length < 2) return { mean, lower95: -1, upper95: 1 };
  let seed = statistics.seed >>> 0;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const means = Array.from({ length: statistics.samples }, () => {
    let total = 0;
    for (let i = 0; i < differences.length; i++)
      total += differences[Math.floor(random() * differences.length)]!;
    return total / differences.length;
  }).sort((a, b) => a - b);
  return {
    mean,
    lower95: means[Math.floor(means.length * 0.025)]!,
    upper95: means[Math.ceil(means.length * 0.975) - 1]!,
  };
}
