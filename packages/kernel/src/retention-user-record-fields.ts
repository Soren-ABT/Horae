/** Closed persisted field sets audited against owning writers; reference semantics live in domain rules. */
export const USER_RECORD_FIELDS: Readonly<Record<string, string>> = {
  'global-memory-profile': 'revision enabled items',
  'global-memory-scope': 'taskId revision paused',
  'agentmd-profile': 'revision enabled builtin personal preferences chapters',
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
    'attemptHash attemptOperationIds id taskId scopeId parentCandidateId turnId operationId artifactHash version inputVersion contractVersion authorizationVersion conditionSetHash conditionIds workspaceRevisionHash dossierRef readSet createdSequence',
  'compaction-breaker': 'updatedAt suspendedAt lastFailure sessionId consecutive suspended',
  connection:
    'credentialRef deleted id label provider model revision verification baseUrl backend parameters contextTokens',
  'connection-history':
    'id label provider model revision credentialRef verification deleted baseUrl backend parameters contextTokens',
  'context-compaction':
    'id sessionId taskId consumerKey trigger state surfaceOp baseRevision from to shadowedSeqs shadowedTurnIds startedAt finishedAt provider summaryHash artifactHash applied recovered failure',
  'context-consumer':
    'jobId triggerHash selectedIds rebase publicationJobId clearRevision clearArtifactHashes clearActions',
  'context-gap':
    'consumerKey jobId status history gapId question decisionAffected existingRefs missingType nextReadOrQuery stopCondition id',
  'context-hybrid-lookup': 'resultKey',
  'context-hybrid-result': 'result indexId queryOperationId createdAt',
  'context-job':
    'selectionEpoch discoveryFingerprint maintenance readingUnit readingUnits pendingRender pendingReads auxiliaryCalls auxiliary id consumer authorizationVersion inputVersion contractVersion generation policyHash instructionBundleHash instructionsArtifactHash snapshotHash triggerHash contextArtifactHash executionMaxBytes consumerStateHash previousJobId state slot blocks reads knowledgeBindings calls readCalls readBytes operationId proposalHash reason feedback',
  'context-lexical-result': 'result',
  'context-page-render': 'renderProfileHash originalHash pageIndex artifactHash width height',
  'context-publication':
    'jobId proposalHash viewHash memoryReceipts procedureReceipts readingReceipts unitAnalysisReceipts experienceReceipts compaction summaries',
  'context-read-receipt':
    'jobId consumer authorizationVersion visual id blockId artifactHash offsetBytes lengthBytes contentHash content nextOffsetBytes document provenance',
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
  'context-semantic-vector': 'id indexId blockId vectorHash operationId',
  'context-shared-index': 'indexId manifestHash',
  'context-summary-repair':
    'id consumer jobId operationId oldSummaryHash newSummaryHash gapId restored calls auxiliaryCalls operations readBytes status',
  'context-visual-page':
    'modelBinding parserVersion result operationId deliveredPageImage analysisReportedComplete originalPdfHash pageIndex imageHash producerOperationId verification collectionId documentId generationHash id jobId consumer authorizationVersion artifactHash blockId',
  'harness-policy': 'hash manifest state createdSequence validationHash',
  'harness-policy-default': 'hash reportHash',
  'human-review':
    'researchDelivery unverifiedReasoningReportHashes id taskId decision turnId artifactHash inputVersion contractVersion source assurance createdAt',
  'inherited-knowledge': 'taskId authorizationVersion bindings',
  'knowledge-collection': 'summary catalog',
  'knowledge-pdf-import':
    'requestId intentHash revision state label createdAt updatedAt sources profileHash resourceHash collectionId attempts attemptId ownerEpoch activeProcess exitUnconfirmed cancelRequested collection diagnostics registrationHash',
  'knowledge-pdf-import-owner': 'ownerEpoch',
  'memory-application':
    'id taskId scopeId operationId kind exposureIds inputVersion authorizationVersion outcomes feedback sourceProjectId sourceTaskId memoryId version purpose intendedAction conditions unknownConditions conditionDifferences calibrationActions',
  'memory-comparison-prediction':
    'taskId scopeId operationId sequence inputVersion contractVersion authorizationVersion priorOperationIds artifactHash action',
  'memory-comparison-result':
    'artifactHash taskId comparisonId operationId candidateId sourceKeys action confirmation actual measurement',
  'memory-discovery': 'cards taskId scopeId query policyHash',
  'memory-exposure':
    'id taskId scopeId operationId viewId memoryId version kind contentHash offsetBytes lengthBytes',
  'memory-hybrid-lookup': 'resultKey',
  'memory-hybrid-result': 'scores queryOperationId',
  'memory-maintenance-patch': 'jobId proposalHash status reason receipts',
  'memory-maintenance-pending': 'taskId eventCutoff reason jobId allocation',
  'memory-policy-archive': 'frontier specialists',
  'memory-policy-candidate': 'hash baseHash stage patch provenance state',
  'memory-policy-fusion': 'baseHash candidateHashes validation',
  'memory-retrieval-state': 'state version',
  'memory-transfer-feedback':
    'sourceTaskId consumerTaskId memoryId version applicationId conditions differences calibration feedback',
  'memory-transfer-snapshot': 'tasks',
  'model-execution':
    'legacyRetryAuthorizedAt operationId taskId requestArtifactHash request maxOutputTokens config priceProfile priceProfileHash binding turnKey inputVersion contractVersion attemptHash contextJobId originRuntime consumer nativeSessionId contextArtifactHash turnId',
  'model-result':
    'operationId taskId nativeUsage nativeCompletionHash reason terminal hasErrors candidateArtifactHash responseArtifactHash partialResponseArtifactHash reasoningSummary reasoningSummaryTruncated billing streamArtifactHash timing paymentRequired failure requestRejected toolProtocolError nativeWriteTruncated textWriteTruncated emptyReply contextWindowExceeded answerInterrupted nativeToolAbsent nativeToolDiscarded',
  'model-task-plan': 'taskId kind prompt modelBinding priceProfile maxOutputTokens reservation',
  'native-pending': 'sessionId operationId turnId promptHash advertisedTools',
  'native-session':
    'clearRevision readbackProjection id taskId scopeId bindingHash boundaryHash revision turns activeStart',
  'personal-memory-proposal':
    'proposalHash version sourceTaskId sourceScopeId sourceMemoryId sourceMemoryVersion sourceOperationId sourceInputVersion sourceContractVersion sourceAuthorizationVersion sourceRefs snapshotHash environmentHash expectedVersion proposedBy acceptedBy proposalId sequence status reason previousVersion recheckWhen conditions details id target projectId key kind content dependencies sourceBindings recordedAt retrievalState',
  procedure:
    'version state createdSequence definition codeHash taskId scopeId operationId authorizationVersion sourceBindings sourceProblemHash validation',
  'procedure-application':
    'conditionEvidence validationCaseHash taskId scopeId requestId version originalCall compiledCall environmentHash inputBindingsHash sampleHash problemHash',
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
    'target details dependencies sourceBindings recordedAt retrievalState conditions recheckWhen id version projectId key kind content sourceTaskId sourceScopeId sourceMemoryId sourceMemoryVersion sourceOperationId sourceInputVersion sourceContractVersion sourceAuthorizationVersion sourceRefs snapshotHash environmentHash expectedVersion proposedBy acceptedBy proposalId proposalHash sequence status reason previousVersion',
  'project-memory-receipt': 'inputHash receipts taskId scopeId',
  'reasoning-adoption':
    'createdSequence id taskId handoffId decision reason artifactHash inputVersion contractVersion authorizationVersion freshness',
  'reasoning-auto-advisory':
    'taskId sourceRunId candidateTurnId candidateArtifactHash inputVersion contractVersion authorizationVersion ownerEpoch policyRevision budgetMicroUsd status assurance checkCoverage responseOperationId disposition createdSequence consumer triggerId workUnitId workUnitEpoch reportArtifactHash',
  'reasoning-auto-evidence': 'taskId triggerId runId',
  'reasoning-auto-run': 'triggerId evidenceKey',
  'reasoning-auto-trigger':
    'consumer createdSequence id taskId policyRevision runId evidenceKey normalizedProposalHash sourceTurnIds sourceArtifactHashes evidenceFingerprint rootTurnCount status reason workUnitId artifactHash',
  'reasoning-check':
    'taskId workUnitId artifactHash workUnitEpoch id candidateTurnId candidateArtifactHash status reason source assurance',
  'reasoning-consumed': 'taskId assurance',
  'reasoning-current': 'workUnitId',
  'reasoning-execution-plan':
    'id version taskId workUnitId configArtifactHash solver critic synthesis rounds',
  'reasoning-handoff':
    'createdSequence candidateTurnId id taskId workUnitId producerEpoch reportArtifactHash candidateArtifactHash artifactHash consumerTaskId consumerScopeId consumer inputVersion contractVersion authorizationVersion sourceRevisionHash freshness',
  'reasoning-policy':
    'taskId revision mode artifactHash bindingHash maxAutoMicroUsd dialogue limits',
  'reasoning-stage':
    'accepted execution dialogue id taskId workUnitId epoch turnId ordinal operationId artifactHash kind',
  'reasoning-work-unit':
    'singlePass rootModelBinding recallReasoningStages executionPlan executionState dialogue dialogueInterventions origin autoPolicyRevision autoTriggerId assurance checkCoverage userMessages recallMessageIds recallSources recallToolRequestIds recallKnowledge recallStages history taskId revision sourceRunId requestHash question configArtifactHash target sourceRevisionHash slot state waitReason reason maxCalls callsAllocated budgetMicroUsd frontier candidate checks createdSequence consumer execution workUnitId epoch inputVersion contractVersion authorizationVersion ownerEpoch',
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
    'revision quota version id label provider endpoint backend credentialRef credentialGeneration quotaGroupId enabled deleted',
  'resource-api-history':
    'revision quota version id label provider endpoint backend credentialRef credentialGeneration quotaGroupId enabled deleted',
  'resource-binding':
    'apiConnectionId apiRevision modelEntryId modelRevision quotaGroupId connectionId connectionRevision legacy',
  'resource-catalog': 'revision',
  'resource-cooldown': 'until',
  'resource-credential': 'apiConnectionId credentialGeneration credentialRef quotaGroupId',
  'resource-migration': 'id appliedAt workspaceEdits',
  'resource-model':
    'capabilities revision version id label deleted verification apiConnectionId model maxOutputTokens enabled expectedRevision parameters',
  'resource-model-history':
    'version id revision label deleted verification apiConnectionId model capabilities maxOutputTokens enabled expectedRevision parameters',
  'resource-pool': 'revision enabled role members defaultModelEntryId strategy',
  'resource-preferences':
    'revision strategy executorPool pinnedModelEntryId ultraLargeModelEntryId ultraSmallModelEntryId extraReview reviewRounds autoReasoning reasoning contextManagement limits workspaceEdits approvalMode memoryProjectIds',
  'resource-release':
    'external settled operationId taskId groupId apiConnectionId credentialGeneration releasedAt retriedAt reservedTokens identityHash',
  'resource-root-handoff': 'taskId epoch artifactHash routeDecisionId previousPlanId',
  'resource-route':
    'version id taskId scopeId epoch role snapshotHash modelEntryId reason candidate',
  'role-calibration':
    'version samples failures outcomeLevel lower95 confirmed reportHash taskFamily role modelKey toolsHash contextPolicyHash maxOutputTokens surfaceHash capabilityHash',
  'runtime-context-current': 'id operationId artifactHash',
  'runtime-context-view':
    'artifactHash id taskId scopeId operationId turnId architecture generation policyHash inputVersion contractVersion authorizationVersion contextArtifactHash instructionsHash workingStateHash actualInputHash inputBytes inputTokens outputReserve inputCeiling budget sources ownSources omittedIds requiredRefs sessionId retainedNativeTurns toolResultPruning previousViewId',
  'runtime-controller-archive': 'binding state handoffHash',
  'runtime-deferred-review': 'reviewer rounds reason',
  'runtime-object': 'ref taskId scopeId sourceId authorizationVersion createdSequence',
  'runtime-run-policy': 'taskId runId policyHash sequence',
  'runtime-switch':
    'id taskId source target state reason requestedAt sourceOwnerEpoch hostOwnerEpoch inputVersion contractVersion authorizationVersion sourceRunId resume routeId snapshotHash policyHash handoffHash',
  'runtime-switch-current':
    'id taskId source target state reason requestedAt sourceOwnerEpoch hostOwnerEpoch inputVersion contractVersion authorizationVersion sourceRunId resume routeId snapshotHash policyHash handoffHash',
  'single-runtime':
    'reasoningWorkUnitId taskId revision phase resumePhase runId sessionId contextViewId pendingActionIds incumbentCandidateId lastEventSequence',
  'task-attachment':
    'id taskId target selections items artifactHash createdAt state authorizationVersion',
  'task-memory':
    'schemaVersion recordedAt details dependencies retrievalState sourceBindings conditions recheckWhen producer kind id version taskId scopeId key content sources operationId inputVersion contractVersion authorizationVersion state previousVersion',
  'task-memory-receipt':
    'taskId scopeId operationId inputHash sequence receipts authorizationVersion contractVersion',
  'task-memory-version':
    'schemaVersion recordedAt details dependencies retrievalState sourceBindings conditions recheckWhen producer kind id version taskId scopeId key content sources operationId inputVersion contractVersion authorizationVersion state previousVersion',
  'task-resources':
    'version taskId revision catalogRevision preferences directChatModelId pools artifactHash',
  'task-runtime':
    'revision policyArtifactHash taskId architecture implementationVersion generation controllerStateId resourcesSnapshotId migrationId',
  'tool-surface-expansion': 'names',
  'ultra-runtime':
    'reasoningWorkUnitId contextViewId taskId revision teamPhase resumePhase runId commanderSessionId planId dispatchIntentIds integrationCandidateIds lastEventSequence',
  'user-collaboration':
    'id taskId revision policyVersion configArtifactHash createdAt reason primary reviewer rounds state',
  'user-collaboration-stage':
    'planId revision generation phase round inputVersion contractVersion authorizationVersion id taskId turnId artifactHash stageArtifactHash createdAt',
  'user-handoff':
    'id taskId artifactHash createdAt reason from to inputVersion contractVersion authorizationVersion sourceRevision committedRevision ownerEpoch',
  'user-inbox':
    'requestHash request messageBytes attachmentReferenceBytes receipt fence queuePosition queuePredecessorId',
  'user-inbox-outbox': 'submissionId taskId sequence status runId',
  'user-knowledge-grant':
    'taskId collectionId generationHash catalogHash authorizationVersion state documentIds',
  'user-message':
    'internal attachments attachmentAssociationId reasoningWorkUnitId id taskId sequence role inputVersion contractVersion artifactHash operationId turnId kind workspaceCheckpoint fileDelivery',
  'user-question': 'taskId questionId question createdAt',
  'user-root':
    'taskId goal hardConstraints acceptanceCriteria acceptancePolicy modelBinding priceProfile maxOutputTokens',
  'user-run':
    'state reason previousRunId reasoningOnlyWorkUnitId reasoningAllowance scheduledDeadline id taskId inputVersion contractVersion maxSteps stepsAllocated runtimeOwnerEpoch',
  'user-state':
    'architectureHandoffHash recallKnowledge recallStages collaborationId taskId lastHandoffId handoffToolRequestIds continuedDialogueReportId runId nextMessageSequence nextTurnOrdinal candidate frontier frontierSourceMessageId recallMessageIds recallSources recallToolRequestIds history lastProposalHash repeatedProposals rootWorkspaceCheckpoint lastReasoningRejection dialogueAttributionCorrection',
  'user-tool-budget':
    'callsAllocated resultBytesUsed resultBytesReserved scannedBytesUsed scannedBytesReserved',
  'user-tool-request':
    'originRuntime consumer batchIndex ruleFingerprint id taskId sourceTurnId sourceOperationId sourceProposalHash inputVersion contractVersion authorizationVersion snapshotId manifestHash capabilityManifestHash call knowledge knowledgeRanking research webSearchRevision mcpBinding executionJobId workspaceId revisionHash writtenBytesReserved argsHash state reason attemptId attempt dispatchedAt settledAt resultBytesReserved scannedBytesReserved resultArtifactHash receiptArtifactHash resultStatus consumedByTurn',
  'user-turn':
    'evidenceFingerprint dialogueReportWorkUnitId legacyDialogueReportWorkUnitId duringDialogue reasoningAdvisory reasoning collaboration id taskId runId ordinal turnKey inputVersion contractVersion operationId status startedAt settledAt contextArtifactHash requestArtifactHash responseArtifactHash proposalKind capabilityManifestHash',
};
