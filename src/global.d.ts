import type {
  AccountMeta,
  ActivityEntry,
  AgentInboxSummary,
  AgentRequest,
  AgentRequestStatus,
  CloudAccountStatus,
  CloudBridgeStatus,
  CloudDeviceSummary,
  CloudRemoteCommandInput,
  CloudRemoteCommandSummary,
  DesktopEnvironment,
  HostStatus,
  RuntimeEventBridgeStatus,
  RuntimeSnapshot,
  SecretMeta,
  Settings,
  SkillCandidateInspection,
  SkillCandidateRecord,
  SkillCandidateValidationReport,
  SkillManagerSnapshot,
  UserSkillManifest,
  UserSkillRegistrySummary,
  WorkflowSkillDiscoveryResult,
  TunnelStatus,
  ConnectivityIncidentState,
  ConnectivityTimelineEntry,
} from "./types";

declare global {
  interface Window {
    owlDesktop: {
      environment(): Promise<DesktopEnvironment>;
      mailAccounts(): Promise<Array<{id:string;provider:"yahoo"|"exmail"|"gmail";address:string;label:string;createdAt:string}>>;
      mailConnect(input:{provider:"yahoo"|"exmail"|"gmail";address:string;label?:string;password:string}):Promise<{id:string;provider:string;address:string;label:string;createdAt:string}>;
      mailDisconnect(id:string):Promise<{disconnected:boolean}>;
      directMcpStatus(): Promise<{
        ready: boolean;
        mode: string;
        tunnelId?: string;
      }>;
      listActivity(): Promise<ActivityEntry[]>;
      statistics(): Promise<import("./statistics/statisticsModel").UsageStatisticsSnapshot>;
      refreshRuntime(options?: { quiet?: boolean; detailedMcp?: boolean }): Promise<RuntimeSnapshot>;
      listRuntimeApprovals(): Promise<unknown>;
      listObservationWorkstreams(): Promise<Array<{id:string;label:string;kind:string;status:string;updatedAt:string}>>;
      grantObservation(observer:string,targets:string[]):Promise<{authorized:boolean;expiresAt?:string;targetCount?:number}>;
      revokeObservation(observer:string):Promise<{revoked:boolean}>;
      listMissionReviews(): Promise<Array<{
        workstreamId: string;
        goal: string;
        label: string | null;
        status: "approved" | "needs_review";
        reason: string;
        reviewDigest: string;
        enabledPermissionIds: string[];
        scope: {
          workspaceRoot: string | null;
          allowedRepositories: string[];
          prohibitedChanges: string[];
          acceptanceCriteria: string[];
          executionPermissions?: Array<{
            id: string;
            executable: string;
            cwd: string;
            argv: string[];
            workspaceMode: "read" | "write";
            writableRoots: string[];
            sandbox: {type:string; requiredArgvSegments:string[][]};
          }>;
        } | null;
        pendingProgressBoundary: boolean;
      }>>;
      approveMission(workstreamId: string, confirmation: {
        confirmed: true;
        reviewDigest: string;
        enabledPermissionIds: string[];
      }): Promise<{
        approved: boolean;
        workstreamId?: string;
      }>;
      revokeMission(workstreamId: string): Promise<{
        approved: false;
        revoked: boolean;
        workstreamId: string;
      }>;
      approveRuntimeApproval(approvalId: string): Promise<unknown>;
      denyRuntimeApproval(approvalId: string): Promise<unknown>;
      monitorTaskDetail(
        taskId: string,
        includeResults?: boolean,
      ): Promise<Record<string, unknown>>;
      cloudStatus(): Promise<CloudBridgeStatus>;
      cloudAccountStatus(): Promise<CloudAccountStatus>;
      cloudLogin(): Promise<{ status: string; provider: string; region: string | null; redirectUri: string }>;
      cloudReauthorize(): Promise<{
        status: string;
        interactionRequired: boolean;
        runtimeAccess?: { state?: string } | null;
        provider?: string;
        region?: string | null;
        redirectUri?: string;
      }>;
      cloudLogout(): Promise<CloudAccountStatus>;
      onCloudAccountUpdated(callback: (value: CloudAccountStatus) => void): () => void;
      cloudProbe(): Promise<{ ok?: boolean; service?: string; contractVersion?: string }>;
      cloudStart(): Promise<CloudBridgeStatus>;
      cloudStop(): Promise<CloudBridgeStatus>;
      cloudSync(): Promise<CloudBridgeStatus>;
      recoverConnectivity(): Promise<{
        recovery: {
          ready: boolean;
          code: string | null;
          message: string;
          nextAction: "none" | "account" | "diagnostics";
        };
        mode: "cloud_durable" | "managed_tunnel" | "custom_tunnel";
        tunnel: TunnelStatus | null;
        cloudMcp: RuntimeSnapshot["cloudMcp"] | null;
        managedTunnel?: {
          mode?: "managed_tunnel" | "cloud_durable";
          managedTunnel?: {
            available?: boolean;
            state?: string;
            tunnelId?: string;
            controlPlaneBaseUrl?: string;
            pollTimeoutMs?: number;
            credentialSource?: "device";
            reason?: string;
          };
        } | null;
      }>;
      cloudListDevices(): Promise<CloudDeviceSummary[]>;
      cloudRotateCurrentDeviceCredential(): Promise<{
        deviceId: string;
        rotated: true;
      }>;
      cloudRevokeCurrentDevice(): Promise<CloudDeviceSummary>;
      cloudListCommands(
        deviceId: string,
        limit?: number,
      ): Promise<CloudRemoteCommandSummary[]>;
      cloudCreateCommand(
        deviceId: string,
        input: CloudRemoteCommandInput,
      ): Promise<CloudRemoteCommandSummary>;
      cloudCancelCommand(commandId: string): Promise<CloudRemoteCommandSummary>;
      agentInboxSummary(): Promise<AgentInboxSummary>;
      runtimeEventStatus(): Promise<RuntimeEventBridgeStatus>;
      runtimeEventSync(): Promise<RuntimeEventBridgeStatus>;
      runtimeEventRetrySavedCursor(): Promise<RuntimeEventBridgeStatus>;
      listAgentRequests(input?: {
        statuses?: AgentRequestStatus[];
        limit?: number;
      }): Promise<AgentRequest[]>;
      cancelAgentRequest(requestId: string): Promise<AgentRequest | null>;
      skillSnapshot(): Promise<SkillManagerSnapshot>;
      skillDryRun(skillId: string, args: Record<string, unknown>): Promise<unknown>;
      skillRun(skillId: string, args: Record<string, unknown>): Promise<unknown>;
      skillDiscover(request?: {
        minSuccessfulRuns?: number;
        scanLimit?: number;
        limit?: number;
        includeBlocked?: boolean;
      }): Promise<WorkflowSkillDiscoveryResult>;
      skillCandidateSubmit(manifest: UserSkillManifest): Promise<{
        idempotent: boolean;
        candidate: SkillCandidateRecord;
      }>;
      skillCandidateGet(candidateId: string): Promise<SkillCandidateRecord>;
      skillCandidateRevise(
        candidateId: string,
        expectedDigest: string,
        manifest: UserSkillManifest,
      ): Promise<{
        idempotent: boolean;
        candidate: SkillCandidateRecord;
      }>;
      skillCandidateValidate(
        candidateId: string,
        expectedDigest?: string,
      ): Promise<SkillCandidateValidationReport>;
      skillCandidateDismiss(
        candidateId: string,
        expectedDigest?: string,
      ): Promise<SkillCandidateRecord>;
      skillCandidateCompileTest(
        candidateId: string,
        expectedDigest: string,
        inputs: Record<string, unknown>,
      ): Promise<{
        compiled: boolean;
        idempotent?: boolean;
        candidateId?: string;
        candidateDigest?: string;
        inputDigest?: string;
        task?: Record<string, unknown> & { id?: string; status?: string };
        validation?: SkillCandidateValidationReport;
        inputErrors?: Array<Record<string, unknown>>;
        compileErrors?: Array<Record<string, unknown>>;
      }>;
      skillCandidateRunTest(taskId: string): Promise<unknown>;
      skillCandidateInspect(
        candidateId: string,
        testTaskId?: string,
      ): Promise<SkillCandidateInspection>;
      skillCandidatePromote(
        candidateId: string,
        expectedDigest: string,
        testTaskId: string,
        confirm: boolean,
      ): Promise<{
        promoted?: boolean;
        idempotent?: boolean;
        receipt?: Record<string, unknown>;
        registry?: Record<string, unknown>;
        readiness?: { promotable: boolean; reasons: string[] };
        validation?: SkillCandidateValidationReport;
        test?: unknown;
      }>;
      userSkillSetEnabled(
        skillId: string,
        enabled: boolean,
      ): Promise<{ idempotent: boolean; skill: UserSkillRegistrySummary }>;
      userSkillActivateVersion(
        skillId: string,
        version: string,
      ): Promise<{ idempotent: boolean; skill: UserSkillRegistrySummary }>;
      userSkillRollback(
        skillId: string,
        version?: string,
      ): Promise<{ idempotent: boolean; skill: UserSkillRegistrySummary }>;
      userSkillUninstall(
        skillId: string,
        version?: string,
      ): Promise<{ idempotent: boolean; skill: UserSkillRegistrySummary }>;
      hostStatus(): Promise<HostStatus>;
      hostRestart(): Promise<HostStatus>;
      hostStop(): Promise<HostStatus>;
      tunnelStatus(): Promise<TunnelStatus>;
      connectivityIncident(): Promise<ConnectivityIncidentState>;
      connectivityTimeline(): Promise<ConnectivityTimelineEntry[]>;
      tunnelStart(): Promise<TunnelStatus>;
      tunnelStop(): Promise<TunnelStatus>;
      listAccounts(): Promise<AccountMeta[]>;
      connectYoutubeAccount(id:string): Promise<AccountMeta>;
      getInstagramConfig(): Promise<{appId:string;secretConfigured:boolean;redirectUri:string|null}>;
      saveInstagramConfig(input:{appId:string;appSecret:string}): Promise<{appId:string;secretConfigured:boolean}>;
      connectInstagramAccount(id:string): Promise<AccountMeta>;
      chooseInstagramReel(): Promise<string|null>;
      publishInstagramReel(input:{accountId:string;mediaPath:string;caption:string;approved:true}): Promise<{published:boolean;replayed:boolean;mediaId:string;permalink:string}>;
      getYoutubeClientSecretStatus(): Promise<{configured:boolean}>;
      saveYoutubeClientSecret(value:string): Promise<{configured:boolean}>;
      upsertAccount(input: {
        id?: string;
        service: string;
        label: string;
        identifier?: string;
        authMethod: AccountMeta["authMethod"];
        secret?: string;
        browserProfileId?: string | null;
        notes?: string;
      }): Promise<AccountMeta>;
      deleteAccount(id: string): Promise<{ ok: boolean }>;
      setAccountStatus(
        id: string,
        status: string,
        options?: { expiresAt?: string | null },
      ): Promise<AccountMeta>;
      accountCapabilities(id: string): Promise<{
        canProvideStoredSecret: boolean;
        requiresHumanChallenge: boolean;
        browserSessionPreferred: boolean;
        nativeSessionPreferred: boolean;
      } | null>;
      getWindowsGuiMode(): Promise<import("./types").WindowsGuiStatus>;
      setWindowsGuiMode(mode:import("./types").WindowsGuiMode): Promise<import("./types").WindowsGuiStatus>;
      getRuntimePermissions(): Promise<import("./types").RuntimePermissionProjection>;
      setRuntimePermission(key:import("./types").RuntimePermissionKey,mode:"blocked"|"review"|"enabled"): Promise<import("./types").RuntimePermissionProjection>;
      applyRuntimePermissions(): Promise<{applied:boolean;reason?:string}>;
      getUploadConsent(): Promise<{roots:string[]}>;
      addUploadFolder(): Promise<{roots:string[]}>;
      revokeUploadConsent(kind:"folder",value:string): Promise<{roots:string[]}>;
      getSettings(): Promise<Settings>;
      pickAllowedFolders(): Promise<string[]>;
      updateSettings(patch: Partial<Settings>): Promise<Settings>;
      listSecrets(): Promise<SecretMeta[]>;
      upsertSecret(input: {
        id?: string;
        name: string;
        project: string;
        value: string;
      }): Promise<SecretMeta>;
      deleteSecret(id: string): Promise<{ ok: boolean }>;
    };
  }
}

export {};
