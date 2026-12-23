import { canonicalizePinEntries } from "./canonicalizer.ts";
import type { ReferenceEdge } from "./deepScan.ts";
import { computeReferenceClosurePins } from "./referenceClosure.ts";
import type { ShallowGroup } from "./shallow.ts";
import { PIN_REASONS, type HistoryPinReason, type PinEntry } from "./types.ts";

interface PinGroupFlags {
  isSystem: boolean;
  isSpecialFirst: boolean;
  hasConfigUpdate: boolean;
  hasAdditionalTools: boolean;
  isStandaloneReasoning: boolean;
}

function baseReasonsForGroup(group: PinGroupFlags): Set<HistoryPinReason> {
  const reasons = new Set<HistoryPinReason>();
  if (group.isSystem) reasons.add("system");
  if (group.isSpecialFirst) reasons.add("specialFirst");
  if (group.hasConfigUpdate) reasons.add("configuration_update");
  if (group.hasAdditionalTools) reasons.add("additional_tools");
  if (group.isStandaloneReasoning) reasons.add("reasoning");
  return reasons;
}

function addReferencePins(
  pinMap: Map<number, Set<HistoryPinReason>>,
  groupIndexes: ReadonlySet<number>,
  reason: HistoryPinReason
): void {
  for (const groupIndex of groupIndexes) {
    const reasons = pinMap.get(groupIndex);
    if (reasons) reasons.add(reason);
    else pinMap.set(groupIndex, new Set([reason]));
  }
}

export function computeGroupPinReasons(
  groups: readonly ShallowGroup[],
  referenceEdges: readonly ReferenceEdge[]
): Map<number, Set<HistoryPinReason>> {
  const pinMap = new Map<number, Set<HistoryPinReason>>();
  let latestUser: number | null = null;
  for (const group of groups) {
    pinMap.set(group.index, baseReasonsForGroup(group));
    if (group.isRealUser) latestUser = group.index;
  }
  if (latestUser !== null) pinMap.get(latestUser)?.add("latestUser");
  if (groups.length > 0) {
    pinMap.get(groups[groups.length - 1].index)?.add("lastGroup");
  }

  const pairs = referenceEdges.map(
    (edge) => [edge.sourceGroup, edge.targetGroup] as [number, number]
  );
  const { sourcePins, targetPins } = computeReferenceClosurePins(pairs);
  addReferencePins(pinMap, sourcePins, "referenceSource");
  addReferencePins(pinMap, targetPins, "reference");
  return pinMap;
}

export function countPins(pinMap: Map<number, Set<HistoryPinReason>>): {
  pinnedGroups: number;
  pinReasonCounts: Partial<Record<HistoryPinReason, number>>;
} {
  const pinReasonCounts: Partial<Record<HistoryPinReason, number>> = {};
  let pinnedGroups = 0;
  for (const reason of PIN_REASONS) pinReasonCounts[reason] = 0;
  for (const reasons of pinMap.values()) {
    if (reasons.size > 0) pinnedGroups += 1;
    for (const reason of reasons) {
      pinReasonCounts[reason] = (pinReasonCounts[reason] ?? 0) + 1;
    }
  }
  return { pinnedGroups, pinReasonCounts };
}

export function windowPinEntries(
  pinMap: Map<number, Set<HistoryPinReason>>,
  windowStart: number | null,
  windowEnd: number | null
): PinEntry[] {
  const pairs: Array<[string, number]> = [];
  if (windowStart !== null && windowEnd !== null) {
    for (let index = windowStart; index <= windowEnd; index += 1) {
      const reasons = pinMap.get(index);
      if (!reasons) continue;
      for (const reason of reasons) pairs.push([reason, index]);
    }
  }
  return canonicalizePinEntries(pairs);
}
