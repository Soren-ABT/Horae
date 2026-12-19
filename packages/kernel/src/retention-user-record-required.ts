/** Required/non-null writer fields; partial writer variants use the intersection, then domain schemas validate nested references. */
export const USER_RECORD_REQUIRED_FIELDS: Readonly<Record<string, string>> = {
  'global-memory-profile': 'revision enabled items',
  'global-memory-scope': 'taskId revision paused',
  'agentmd-profile': 'revision enabled builtin personal',
  'agentmd-run': 'taskId runId sources',
  'artifact-export': 'id taskId artifactHash fileName bytes createdAt',
  'attachment-intake':
    'requestId intentHash revision state createdAt updatedAt sources profileHash resourceHash attempts attemptId ownerEpoch activeProcess exitUnconfirmed cancelRequested diagnostics manifestHash registrationHash',
  'attachment-intake-owner': 'ownerEpoch',
  'candidate-attempt':
    'artifactHash id taskId runId scopeId scopeEpoch generation inputVersion contractVersion authorizationVersion startWorkspaceRevisionHash modelBindingHash policyHash taskBudgetLimit scopeBudgetLimit availableBudgetAtStart firstOperationId contextArtifactHash',
  'candidate-incumbent': 'candidateId',
  'candidate-selection': 'id taskId candidateId artifactHash reason previousRevision',
  'candidate-version':
    'id taskId scopeId parentCandidateId turnId operationId artifactHash version inputVersion contractVersion authorizationVersion conditionSetHash conditionIds workspaceRevisionHash dossierRef readSet createdSequence',
  'compaction-breaker': 'updatedAt sessionId consecutive suspended',
  connection: 'credentialRef deleted id label provider model revision verification',
  'connection-history': 'id label provider model revision credentialRef verification deleted',
  'context-compaction':
    'id sessionId taskId consumerKey trigger state surfaceOp baseRevision from to shadowedSeqs shadowedTurnIds startedAt provider applied',
  'context-consumer': 'jobId triggerHash selectedIds rebase',
  'context-gap': '',
  'context-hybrid-lookup': 'resultKey',
  'context-hybrid-result': 'result indexId queryOperationId createdAt',
  'context-job':
    'id consumer authorizationVersion inputVersion contractVersion generation policyHash instructionBundleHash instructionsArtifactHash snapshotHash triggerHash contextArtifactHash executionMaxBytes consumerStateHash previousJobId state slot blocks reads knowledgeBindings calls readCalls readBytes operationId proposalHash reason feedback',
  'context-lexical-result': 'result',
  'context-page-render': 'renderProfileHash originalHash pageIndex artifactHash width height',
  'context-publication':
    'jobId proposalHash viewHash memoryReceipts procedureReceipts readingReceipts unitAnalysisReceipts experienceReceipts compaction summaries',
  'context-read-receipt':
    'jobId consumer authorizationVersion id blockId artifactHash offsetBytes lengthBytes contentHash content nextOffsetBytes',
  'context-reading':
    'id taskId runId scopeId consumer authorizationVersion artifactHash documentId totalBytes originalPdfHash allPagesHaveText delivered analyses deliveredBytes coverageComplete analysisReportedComplete',
  'context-reading-consumer': 'runId consumer',
  'context-reading-operation': 'ids',
  'context-reading-plan':
    'id consumerKey consumer authorizationVersion generationHash collectionId documentId artifactHash originalPdfHash totalPages purpose state revision units analyses reason',
  'context-search-step':
    'id jobId consumerKey gapId request sources repeatedSourceReadIds newSourceCount',
  'context-selection': 'jobId snapshotHash proposalHash budget omitted',
  'context-semantic-index': '',
  'context-semantic-vector': 'vectorHash operationId',
  'context-shared-index': 'indexId manifestHash',
  'context-summary-repair':
    'id consumer jobId operationId oldSummaryHash newSummaryHash gapId restored calls auxiliaryCalls operations readBytes status',
  'context-visual-page':
    'modelBinding parserVersion result operationId deliveredPageImage analysisReportedComplete originalPdfHash pageIndex imageHash producerOperationId verification collectionId documentId generationHash id jobId consumer authorizationVersion artifactHash blockId',
  'harness-policy': 'hash manifest state createdSequence validationHash',
  'harness-policy-default': 'hash reportHash',
  'human-review':
    'id taskId decision turnId artifactHash inputVersion contractVersion source assurance createdAt',
  'inherited-knowledge': 'taskId authorizationVersion bindings',
  'knowledge-collection': 'summary catalog',
  'knowledge-pdf-import':
    'requestId intentHash revision state label createdAt updatedAt sources profileHash resourceHash collectionId attempts attemptId ownerEpoch activeProcess exitUnconfirmed cancelRequested collection diagnostics registrationHash',
  'knowledge-pdf-import-owner': 'ownerEpoch',
  'memory-application':
    'id taskId scopeId operationId kind exposureIds inputVersion authorizationVersion outcomes feedback memoryId version purpose intendedAction',
  'memory-comparison-prediction':
    'taskId scopeId operationId sequence inputVersion contractVersion authorizationVersion priorOperationIds artifactHash action',
  'memory-comparison-result':
    'artifactHash taskId comparisonId operationId candidateId sourceKeys action confirmation actual measurement',
  'memory-discovery': 'cards taskId scopeId query policyHash',
  'memory-exposure':
    'id taskId scopeId operationId viewId memoryId version kind contentHash offsetBytes lengthBytes',
  'memory-hybrid-lookup': 'resultKey',
  'memory-hybrid-result': 'scores queryOperationId',
  'memory-maintenance-patch': 'jobId proposalHash status',
  'memory-maintenance-pending': 'taskId eventCutoff reason',
  'memory-policy-archive': 'frontier specialists',
  'memory-policy-candidate': 'hash baseHash stage patch provenance state',
  'memory-policy-fusion': 'baseHash candidateHashes validation',
  'memory-retrieval-state': 'state version',
  'memory-transfer-feedback':
    'sourceTaskId consumerTaskId memoryId version applicationId conditions differences calibration feedback',
  'memory-transfer-snapshot': 'tasks',
  'model-execution':
    'operationId taskId requestArtifactHash request maxOutputTokens config priceProfile priceProfileHash binding turnKey inputVersion contractVersion',
  'model-result': 'operationId taskId reason terminal hasErrors billing streamArtifactHash',
  'model-task-plan': 'taskId kind prompt modelBinding priceProfile maxOutputTokens reservation',
  'native-pending': 'sessionId operationId turnId promptHash advertisedTools',
  'native-session': 'id taskId scopeId bindingHash boundaryHash revision turns activeStart',
  'personal-memory-proposal':
    'proposalHash version sourceTaskId sourceScopeId sourceMemoryId sourceMemoryVersion sourceOperationId sourceInputVersion sourceContractVersion sourceAuthorizationVersion sourceRefs snapshotHash environmentHash expectedVersion proposedBy acceptedBy proposalId sequence status reason previousVersion id projectId key kind content',
  procedure:
    'version state createdSequence definition codeHash taskId scopeId operationId authorizationVersion',
  'procedure-application':
    'conditionEvidence taskId scopeId requestId version originalCall compiledCall environmentHash inputBindingsHash sampleHash problemHash',
  'procedure-case-outcome': 'taskId scopeId version requestId caseHash outcome reason',
  'procedure-decline': 'version reason taskId scopeId operationId',
  'procedure-proposal-receipt':
    'taskId scopeId authorizationVersion inputVersion operationId receipts sequence',
  'procedure-rejection': 'taskId scopeId version requestId inputBindingsHash reason',
  'procedure-validation':
    'requestId jobId procedureVersion inputBindingsHash outputManifestHash checker structureStatus semanticStatus reason',
  'procedure-validation-case': 'caseHash body createdSequence',
  'program-tool-receipt': 'taskId jobId inputHash response',
  'project-memory-proposal':
    'id version projectId key kind content sourceTaskId sourceScopeId sourceMemoryId sourceMemoryVersion sourceOperationId sourceInputVersion sourceContractVersion sourceAuthorizationVersion sourceRefs snapshotHash environmentHash expectedVersion proposedBy acceptedBy proposalId proposalHash sequence status reason previousVersion',
  'project-memory-receipt': 'inputHash receipts taskId scopeId',
  'reasoning-adoption':
    'createdSequence id taskId handoffId decision reason artifactHash inputVersion contractVersion authorizationVersion freshness',
  'reasoning-auto-advisory':
    'taskId sourceRunId candidateTurnId candidateArtifactHash inputVersion contractVersion authorizationVersion ownerEpoch policyRevision budgetMicroUsd status assurance checkCoverage responseOperationId disposition createdSequence triggerId workUnitId workUnitEpoch reportArtifactHash',
  'reasoning-auto-evidence': 'taskId triggerId runId',
  'reasoning-auto-run': 'triggerId evidenceKey',
  'reasoning-auto-trigger':
    'createdSequence id taskId policyRevision runId evidenceKey normalizedProposalHash sourceTurnIds sourceArtifactHashes evidenceFingerprint rootTurnCount status reason workUnitId artifactHash',
  'reasoning-check':
    'taskId workUnitId artifactHash workUnitEpoch id candidateTurnId candidateArtifactHash status reason source assurance',
  'reasoning-consumed': 'taskId',
  'reasoning-current': 'workUnitId',
  'reasoning-execution-plan':
    'id version taskId workUnitId configArtifactHash solver critic synthesis rounds',
  'reasoning-handoff':
    'createdSequence candidateTurnId id taskId workUnitId producerEpoch reportArtifactHash candidateArtifactHash artifactHash consumerTaskId consumerScopeId inputVersion contractVersion authorizationVersion sourceRevisionHash freshness',
  'reasoning-policy': 'taskId revision mode artifactHash bindingHash maxAutoMicroUsd limits',
  'reasoning-stage': 'id taskId workUnitId epoch turnId ordinal operationId artifactHash kind',
  'reasoning-work-unit':
    'taskId revision sourceRunId requestHash question configArtifactHash target sourceRevisionHash slot state waitReason reason maxCalls callsAllocated budgetMicroUsd frontier candidate checks createdSequence workUnitId epoch inputVersion contractVersion authorizationVersion ownerEpoch',
  'reasoning-yield': 'operationId taskId workUnitId runId unusedAllocationReturned',
  'research-check':
    'id taskId policyRevision dossier items unknownCoverage deliveryEligible usage artifactHash createdAt inputVersion contractVersion authorizationVersion ownerEpoch',
  'research-check-current': 'checkId',
  'research-claim-clock': 'revision',
  'research-current': 'id revision artifactHash',
  'research-dossier':
    'taskId policyRevision provenance previousDossier candidateAssociation createdAt id revision artifactHash inputVersion contractVersion authorizationVersion ownerEpoch',
  'research-policy': 'taskId revision kind enabledAt reason artifactHash',
  'resource-api':
    'revision quota version id label provider endpoint credentialRef credentialGeneration quotaGroupId enabled deleted',
  'resource-api-history':
    'revision quota version id label provider endpoint credentialRef credentialGeneration quotaGroupId enabled deleted',
  'resource-binding':
    'apiConnectionId apiRevision modelEntryId modelRevision quotaGroupId connectionId connectionRevision',
  'resource-catalog': 'revision',
  'resource-cooldown': 'until',
  'resource-credential': 'apiConnectionId credentialGeneration credentialRef quotaGroupId',
  'resource-migration': 'id appliedAt workspaceEdits',
  'resource-model':
    'capabilities revision version id label deleted verification apiConnectionId model maxOutputTokens enabled',
  'resource-model-history':
    'version id revision label deleted verification apiConnectionId model capabilities maxOutputTokens enabled',
  'resource-pool': 'revision enabled role members defaultModelEntryId strategy',
  'resource-preferences':
    'revision strategy executorPool pinnedModelEntryId extraReview reviewRounds autoReasoning contextManagement limits workspaceEdits approvalMode',
  'resource-release':
    'operationId taskId groupId apiConnectionId credentialGeneration releasedAt reservedTokens',
  'resource-root-handoff': 'taskId epoch artifactHash routeDecisionId previousPlanId',
  'resource-route':
    'version id taskId scopeId epoch role snapshotHash modelEntryId reason candidate',
  'role-calibration':
    'version samples failures outcomeLevel lower95 confirmed reportHash taskFamily role modelKey toolsHash contextPolicyHash maxOutputTokens',
  'runtime-context-current': 'id operationId artifactHash',
  'runtime-context-view':
    'artifactHash id taskId scopeId operationId turnId architecture generation inputVersion contractVersion authorizationVersion contextArtifactHash instructionsHash workingStateHash actualInputHash inputBytes inputTokens outputReserve inputCeiling sources omittedIds requiredRefs sessionId retainedNativeTurns previousViewId',
  'runtime-controller-archive': 'binding state handoffHash',
  'runtime-deferred-review': '',
  'runtime-object': 'ref taskId scopeId sourceId authorizationVersion createdSequence',
  'runtime-run-policy': 'taskId runId policyHash sequence',
  'runtime-switch':
    'id taskId source target state reason requestedAt sourceOwnerEpoch hostOwnerEpoch inputVersion contractVersion authorizationVersion sourceRunId resume routeId snapshotHash policyHash handoffHash',
  'runtime-switch-current':
    'id taskId source target state reason requestedAt sourceOwnerEpoch hostOwnerEpoch inputVersion contractVersion authorizationVersion sourceRunId resume routeId snapshotHash policyHash handoffHash',
  'single-runtime': 'incumbentCandidateId',
  'task-attachment':
    'id taskId target selections items artifactHash createdAt state authorizationVersion',
  'task-memory':
    'id version taskId scopeId key content sources operationId inputVersion contractVersion authorizationVersion state previousVersion',
  'task-memory-receipt':
    'taskId scopeId operationId inputHash sequence receipts authorizationVersion contractVersion',
  'task-memory-version':
    'id version taskId scopeId key content sources operationId inputVersion contractVersion authorizationVersion state previousVersion',
  'task-resources': 'version taskId revision catalogRevision preferences pools artifactHash',
  'task-runtime':
    'revision policyArtifactHash taskId architecture implementationVersion generation controllerStateId resourcesSnapshotId migrationId',
  'tool-surface-expansion': 'names',
  'ultra-runtime':
    'taskId revision teamPhase resumePhase runId commanderSessionId planId dispatchIntentIds integrationCandidateIds lastEventSequence',
  'user-collaboration':
    'id taskId revision policyVersion configArtifactHash createdAt reason primary reviewer rounds state',
  'user-collaboration-stage':
    'planId revision generation phase round inputVersion contractVersion authorizationVersion id taskId turnId artifactHash stageArtifactHash createdAt',
  'user-handoff':
    'id taskId artifactHash createdAt reason from to inputVersion contractVersion authorizationVersion sourceRevision committedRevision ownerEpoch',
  'user-inbox': 'requestHash request receipt fence',
  'user-inbox-outbox': 'submissionId taskId sequence status runId',
  'user-knowledge-grant':
    'taskId collectionId generationHash catalogHash authorizationVersion state',
  'user-message':
    'id taskId sequence role inputVersion contractVersion artifactHash operationId turnId kind',
  'user-question': 'taskId questionId question createdAt',
  'user-root':
    'taskId goal hardConstraints acceptanceCriteria acceptancePolicy modelBinding priceProfile maxOutputTokens',
  'user-run':
    'state reason id taskId inputVersion contractVersion maxSteps stepsAllocated runtimeOwnerEpoch',
  'user-state':
    'taskId runId nextMessageSequence nextTurnOrdinal candidate frontier frontierSourceMessageId recallMessageIds lastProposalHash repeatedProposals',
  'user-tool-budget':
    'callsAllocated resultBytesUsed resultBytesReserved scannedBytesUsed scannedBytesReserved',
  'user-tool-request':
    'id taskId sourceTurnId sourceOperationId sourceProposalHash inputVersion contractVersion authorizationVersion snapshotId manifestHash capabilityManifestHash call argsHash state reason attemptId attempt resultBytesReserved scannedBytesReserved resultArtifactHash receiptArtifactHash resultStatus consumedByTurn',
  'user-turn':
    'id taskId runId ordinal turnKey inputVersion contractVersion operationId status contextArtifactHash requestArtifactHash responseArtifactHash proposalKind',
};
export const USER_RECORD_NONNULL_FIELDS: Readonly<Record<string, string>> = {
  'global-memory-profile': 'revision enabled items',
  'global-memory-scope': 'taskId revision paused',
  'agentmd-profile': 'revision enabled',
  'agentmd-run': 'taskId runId sources',
  'artifact-export': 'id taskId artifactHash fileName bytes createdAt',
  'attachment-intake':
    'requestId intentHash revision state createdAt updatedAt sources profileHash resourceHash attempts ownerEpoch exitUnconfirmed cancelRequested diagnostics',
  'attachment-intake-owner': 'ownerEpoch',
  'candidate-attempt':
    'artifactHash id taskId scopeEpoch generation inputVersion contractVersion authorizationVersion modelBindingHash taskBudgetLimit availableBudgetAtStart firstOperationId',
  'candidate-incumbent': '',
  'candidate-selection': 'id taskId candidateId artifactHash reason previousRevision',
  'candidate-version':
    'id taskId turnId operationId artifactHash version inputVersion contractVersion authorizationVersion conditionSetHash conditionIds readSet createdSequence',
  'compaction-breaker': 'updatedAt sessionId consecutive suspended',
  connection: 'deleted id label provider model revision verification',
  'connection-history': 'id label provider model revision verification deleted',
  'context-compaction':
    'id sessionId consumerKey trigger state surfaceOp baseRevision from to shadowedSeqs shadowedTurnIds startedAt applied',
  'context-consumer': 'jobId triggerHash selectedIds rebase',
  'context-gap': '',
  'context-hybrid-lookup': '',
  'context-hybrid-result': 'result queryOperationId createdAt',
  'context-job':
    'id authorizationVersion inputVersion contractVersion generation policyHash instructionBundleHash instructionsArtifactHash snapshotHash triggerHash contextArtifactHash executionMaxBytes consumerStateHash state slot blocks reads calls readCalls readBytes',
  'context-lexical-result': 'result',
  'context-page-render': 'renderProfileHash originalHash pageIndex artifactHash width height',
  'context-publication':
    'jobId proposalHash viewHash procedureReceipts readingReceipts unitAnalysisReceipts compaction summaries',
  'context-read-receipt':
    'jobId authorizationVersion id blockId artifactHash offsetBytes lengthBytes contentHash content',
  'context-reading':
    'id taskId runId consumer authorizationVersion artifactHash documentId totalBytes allPagesHaveText delivered analyses deliveredBytes coverageComplete analysisReportedComplete',
  'context-reading-consumer': 'runId consumer',
  'context-reading-operation': 'ids',
  'context-reading-plan':
    'id consumerKey authorizationVersion generationHash collectionId documentId artifactHash purpose state revision units analyses',
  'context-search-step':
    'id jobId consumerKey request sources repeatedSourceReadIds newSourceCount',
  'context-selection': 'jobId snapshotHash proposalHash',
  'context-semantic-index': '',
  'context-semantic-vector': 'vectorHash operationId',
  'context-shared-index': '',
  'context-summary-repair':
    'id jobId operationId oldSummaryHash newSummaryHash restored calls auxiliaryCalls readBytes status',
  'context-visual-page':
    'modelBinding operationId deliveredPageImage analysisReportedComplete producerOperationId verification id jobId authorizationVersion artifactHash blockId',
  'harness-policy': 'hash manifest state createdSequence',
  'harness-policy-default': 'hash reportHash',
  'human-review':
    'id taskId decision turnId artifactHash inputVersion contractVersion source assurance createdAt',
  'inherited-knowledge': 'taskId authorizationVersion',
  'knowledge-collection': 'catalog',
  'knowledge-pdf-import':
    'requestId intentHash revision state label createdAt updatedAt sources profileHash resourceHash collectionId attempts ownerEpoch exitUnconfirmed cancelRequested diagnostics',
  'knowledge-pdf-import-owner': 'ownerEpoch',
  'memory-application':
    'id taskId operationId kind exposureIds inputVersion authorizationVersion outcomes feedback memoryId version purpose intendedAction',
  'memory-comparison-prediction':
    'taskId operationId sequence inputVersion contractVersion authorizationVersion priorOperationIds artifactHash',
  'memory-comparison-result':
    'artifactHash taskId comparisonId operationId sourceKeys confirmation',
  'memory-discovery': 'taskId query',
  'memory-exposure':
    'id taskId operationId viewId memoryId version kind contentHash offsetBytes lengthBytes',
  'memory-hybrid-lookup': '',
  'memory-hybrid-result': 'scores queryOperationId',
  'memory-maintenance-patch': 'jobId proposalHash status',
  'memory-maintenance-pending': 'taskId eventCutoff reason',
  'memory-policy-archive': 'frontier specialists',
  'memory-policy-candidate': 'hash baseHash stage state',
  'memory-policy-fusion': 'baseHash candidateHashes validation',
  'memory-retrieval-state': 'state version',
  'memory-transfer-feedback':
    'sourceTaskId consumerTaskId memoryId version applicationId conditions differences calibration feedback',
  'memory-transfer-snapshot': 'tasks',
  'model-execution':
    'operationId taskId requestArtifactHash maxOutputTokens priceProfileHash binding turnKey inputVersion contractVersion',
  'model-result': 'operationId taskId reason terminal hasErrors billing streamArtifactHash',
  'model-task-plan': 'taskId kind prompt modelBinding priceProfile maxOutputTokens reservation',
  'native-pending': 'sessionId operationId turnId promptHash advertisedTools',
  'native-session': 'id taskId bindingHash boundaryHash revision turns activeStart',
  'personal-memory-proposal':
    'proposalHash version sourceTaskId sourceMemoryId sourceMemoryVersion sourceOperationId sourceInputVersion sourceContractVersion sourceAuthorizationVersion sourceRefs snapshotHash proposedBy proposalId sequence status id projectId key kind content',
  procedure: 'version state createdSequence codeHash taskId operationId authorizationVersion',
  'procedure-application':
    'conditionEvidence taskId requestId version environmentHash inputBindingsHash sampleHash problemHash',
  'procedure-case-outcome': 'taskId version requestId caseHash outcome reason',
  'procedure-decline': 'version reason taskId operationId',
  'procedure-proposal-receipt':
    'taskId authorizationVersion inputVersion operationId receipts sequence',
  'procedure-rejection': 'taskId version requestId inputBindingsHash reason',
  'procedure-validation':
    'requestId jobId procedureVersion inputBindingsHash structureStatus semanticStatus reason',
  'procedure-validation-case': 'caseHash createdSequence',
  'program-tool-receipt': 'taskId jobId inputHash response',
  'project-memory-proposal':
    'id version projectId key kind content sourceTaskId sourceMemoryId sourceMemoryVersion sourceOperationId sourceInputVersion sourceContractVersion sourceAuthorizationVersion sourceRefs snapshotHash proposedBy proposalId proposalHash sequence status',
  'project-memory-receipt': 'inputHash taskId',
  'reasoning-adoption':
    'createdSequence id taskId handoffId decision reason artifactHash inputVersion contractVersion authorizationVersion freshness',
  'reasoning-auto-advisory':
    'taskId sourceRunId candidateTurnId candidateArtifactHash inputVersion contractVersion authorizationVersion ownerEpoch policyRevision budgetMicroUsd status assurance checkCoverage createdSequence triggerId workUnitId workUnitEpoch reportArtifactHash',
  'reasoning-auto-evidence': 'taskId triggerId runId',
  'reasoning-auto-run': 'triggerId evidenceKey',
  'reasoning-auto-trigger':
    'createdSequence id taskId policyRevision runId evidenceKey normalizedProposalHash sourceTurnIds sourceArtifactHashes evidenceFingerprint rootTurnCount status reason artifactHash',
  'reasoning-check':
    'taskId workUnitId artifactHash workUnitEpoch id candidateTurnId candidateArtifactHash status reason source assurance',
  'reasoning-consumed': 'taskId',
  'reasoning-current': '',
  'reasoning-execution-plan':
    'id version taskId workUnitId configArtifactHash solver critic synthesis rounds',
  'reasoning-handoff':
    'createdSequence candidateTurnId id taskId workUnitId producerEpoch reportArtifactHash candidateArtifactHash artifactHash consumerTaskId consumerScopeId inputVersion contractVersion authorizationVersion freshness',
  'reasoning-policy': 'taskId revision mode limits',
  'reasoning-stage': 'id taskId workUnitId epoch turnId ordinal operationId',
  'reasoning-work-unit':
    'taskId revision sourceRunId requestHash question configArtifactHash target slot state maxCalls callsAllocated budgetMicroUsd checks createdSequence workUnitId epoch inputVersion contractVersion authorizationVersion ownerEpoch',
  'reasoning-yield': 'operationId taskId workUnitId runId unusedAllocationReturned',
  'research-check':
    'id taskId policyRevision dossier items unknownCoverage deliveryEligible artifactHash createdAt inputVersion contractVersion authorizationVersion ownerEpoch',
  'research-check-current': 'checkId',
  'research-claim-clock': 'revision',
  'research-current': 'id revision artifactHash',
  'research-dossier':
    'taskId policyRevision provenance createdAt id revision artifactHash inputVersion contractVersion authorizationVersion ownerEpoch',
  'research-policy': 'taskId revision kind enabledAt reason artifactHash',
  'resource-api':
    'revision version id label provider endpoint credentialGeneration quotaGroupId enabled deleted',
  'resource-api-history':
    'revision version id label provider endpoint credentialGeneration quotaGroupId enabled deleted',
  'resource-binding':
    'apiConnectionId apiRevision modelEntryId modelRevision quotaGroupId connectionId connectionRevision',
  'resource-catalog': 'revision',
  'resource-cooldown': 'until',
  'resource-credential': 'apiConnectionId credentialGeneration credentialRef quotaGroupId',
  'resource-migration': 'id appliedAt workspaceEdits',
  'resource-model':
    'revision version id label deleted verification apiConnectionId model maxOutputTokens enabled',
  'resource-model-history':
    'version id revision label deleted verification apiConnectionId model maxOutputTokens enabled',
  'resource-pool': 'revision enabled role strategy',
  'resource-preferences':
    'revision strategy executorPool extraReview reviewRounds autoReasoning contextManagement limits workspaceEdits approvalMode',
  'resource-release':
    'operationId taskId groupId apiConnectionId credentialGeneration releasedAt reservedTokens',
  'resource-root-handoff': 'taskId epoch artifactHash routeDecisionId',
  'resource-route':
    'version id taskId scopeId epoch role snapshotHash modelEntryId reason candidate',
  'role-calibration':
    'version samples failures outcomeLevel lower95 confirmed reportHash taskFamily role modelKey toolsHash contextPolicyHash maxOutputTokens',
  'runtime-context-current': 'id operationId artifactHash',
  'runtime-context-view':
    'artifactHash id taskId operationId turnId architecture generation inputVersion contractVersion authorizationVersion contextArtifactHash instructionsHash workingStateHash actualInputHash inputBytes inputTokens outputReserve inputCeiling sources omittedIds requiredRefs retainedNativeTurns',
  'runtime-controller-archive': 'state handoffHash',
  'runtime-deferred-review': '',
  'runtime-object': 'ref taskId sourceId authorizationVersion createdSequence',
  'runtime-run-policy': 'taskId runId policyHash sequence',
  'runtime-switch':
    'id taskId source target state requestedAt sourceOwnerEpoch hostOwnerEpoch inputVersion contractVersion authorizationVersion resume routeId snapshotHash policyHash',
  'runtime-switch-current':
    'id taskId source target state requestedAt sourceOwnerEpoch hostOwnerEpoch inputVersion contractVersion authorizationVersion resume routeId snapshotHash policyHash',
  'single-runtime': '',
  'task-attachment':
    'id taskId target selections artifactHash createdAt state authorizationVersion',
  'task-memory':
    'id version taskId key content sources operationId inputVersion contractVersion authorizationVersion state',
  'task-memory-receipt':
    'taskId operationId inputHash sequence authorizationVersion contractVersion',
  'task-memory-version':
    'id version taskId key content sources operationId inputVersion contractVersion authorizationVersion state',
  'task-resources': 'version taskId revision catalogRevision preferences pools artifactHash',
  'task-runtime':
    'revision policyArtifactHash taskId architecture implementationVersion generation controllerStateId resourcesSnapshotId',
  'tool-surface-expansion': 'names',
  'ultra-runtime':
    'taskId revision teamPhase dispatchIntentIds integrationCandidateIds lastEventSequence',
  'user-collaboration':
    'id taskId revision policyVersion configArtifactHash createdAt reason primary reviewer rounds',
  'user-collaboration-stage':
    'planId revision generation phase round inputVersion contractVersion authorizationVersion id taskId turnId artifactHash stageArtifactHash createdAt',
  'user-handoff':
    'id taskId artifactHash createdAt reason inputVersion contractVersion authorizationVersion sourceRevision committedRevision ownerEpoch',
  'user-inbox': 'requestHash receipt',
  'user-inbox-outbox': 'submissionId taskId sequence status',
  'user-knowledge-grant':
    'taskId collectionId generationHash catalogHash authorizationVersion state',
  'user-message': 'id taskId sequence role inputVersion contractVersion artifactHash kind',
  'user-question': 'taskId questionId createdAt',
  'user-root':
    'taskId goal hardConstraints acceptanceCriteria acceptancePolicy modelBinding priceProfile maxOutputTokens',
  'user-run':
    'state id taskId inputVersion contractVersion maxSteps stepsAllocated runtimeOwnerEpoch',
  'user-state': 'taskId nextMessageSequence nextTurnOrdinal recallMessageIds repeatedProposals',
  'user-tool-budget':
    'callsAllocated resultBytesUsed resultBytesReserved scannedBytesUsed scannedBytesReserved',
  'user-tool-request':
    'id taskId sourceTurnId sourceOperationId sourceProposalHash inputVersion contractVersion authorizationVersion snapshotId manifestHash capabilityManifestHash argsHash state attempt resultBytesReserved scannedBytesReserved',
  'user-turn':
    'id taskId runId ordinal turnKey inputVersion contractVersion operationId status contextArtifactHash requestArtifactHash',
};
