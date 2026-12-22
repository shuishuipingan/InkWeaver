import type { ProjectSessionContext } from '../shared/ipc-channels'
import type { BlueprintForPreflight, ConsistencyExemption, ConsistencyFinding } from '../shared/consistency-preflight'
import { findBlueprintContinuityRisks, findMissingCharacterStateFindings } from '../shared/consistency-preflight'
import { ipc } from './ipc-client'

export interface ConsistencyPreflightResult {
  findings: ConsistencyFinding[]
  exemptions: ConsistencyExemption[]
}

export async function readConsistencyPreflight(
  session: ProjectSessionContext,
  blueprints: readonly BlueprintForPreflight[],
): Promise<ConsistencyPreflightResult> {
  const exemptions = await ipc.invokeWithProjectSession(
    session, 'db:consistency-exemption-list', session.projectPath,
  )
  const seen = new Set<string>()
  const findings: ConsistencyFinding[] = []
  const batches = await Promise.all(blueprints.map(async blueprint => {
    const projections = await ipc.invokeWithProjectSession(
      session, 'db:continuity-list-before', blueprint.chapterNumber, session.projectPath,
    )
    return [
      ...findBlueprintContinuityRisks(projections, blueprint, exemptions),
      ...findMissingCharacterStateFindings(projections, blueprint, exemptions),
    ]
  }))
  for (const batch of batches) {
    for (const finding of batch) {
      if (seen.has(finding.stableFactKey)) continue
      seen.add(finding.stableFactKey)
      findings.push(finding)
    }
  }
  return { findings, exemptions }
}
