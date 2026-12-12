// npm 11+ prints `npm pack --json` as an array; npm 12 prints an object keyed by package name.
// Accept both so the publish scripts work across npm majors.
export function parseNpmPackSummary(output) {
  const parsed = JSON.parse(output)
  if (Array.isArray(parsed)) {
    return parsed[0]
  }
  return Object.values(parsed)[0]
}
