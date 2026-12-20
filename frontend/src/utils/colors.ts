const USER_CURSOR_COLORS = [
  "#38bdf8", // sky
  "#f472b6", // pink
  "#4ade80", // green
  "#fbbf24", // amber
  "#c084fc", // violet
  "#fb7185", // rose
];

/** Returns a deterministic vibrant color for a given userId. */
export function getUserColor(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  }
  return USER_CURSOR_COLORS[Math.abs(hash) % USER_CURSOR_COLORS.length];
}
