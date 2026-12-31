import type { RobotFileEndpoint } from "../../core/robotFileDelivery";

function normalizedHost(host: string): string {
  const normalized = host.toLowerCase();
  if (!normalized.includes(":")) return normalized;
  try {
    const literal = normalized.startsWith("[") ? normalized : `[${normalized}]`;
    return new URL(`http://${literal}/`).hostname;
  } catch {
    return normalized;
  }
}

export function sameDeployHost(first: string, second: string): boolean {
  return normalizedHost(first) === normalizedHost(second);
}

export function deployTargetEndpoint(busy: boolean, selected: object, applied: object | null, authored?: RobotFileEndpoint, active?: RobotFileEndpoint): RobotFileEndpoint | null {
  return !busy && selected === applied && authored?.target === "systemcore" && active?.target === authored.target
    && authored.host && sameDeployHost(authored.host, active.host) ? active : null;
}
