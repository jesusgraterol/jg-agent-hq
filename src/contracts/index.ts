// asynchronous agent questions
export {
  AsyncQuestionSchema,
  AsyncInputSchema,
  MAX_ASYNC_INPUT_BYTES,
} from './async-inputs/index.js';
export type { IAsyncQuestion, IAsyncInput } from './async-inputs/index.js';

// constants
export {
  ACTION_PHASES,
  DEFAULT_PAGE_SIZE,
  MAX_ITEM_IMAGE_BYTES,
  MAX_ITEM_IMAGES,
  MAX_ACTIVITY_TEXT_LENGTH,
  MAX_ITEM_TEXT_LENGTH,
  MAX_ACTION_BYTES,
  MAX_PAGE_SIZE,
  MAX_THREAD_NAME_LENGTH,
  MAX_WAIT_MS,
  MAX_WORKSPACE_ROOTS,
  PUBLIC_ERROR_CODES,
  PUBLIC_ERROR_MESSAGES,
} from './constants.js';

// wire contracts
export {
  HqRequestSchema,
  SessionTerminalSchema,
  ThreadSummarySchema,
  ActiveSessionsSchema,
  ThreadsPageSchema,
  ActivitySchema,
  HistoryFileSchema,
  HistoryItemSchema,
  ItemImageMediaTypeSchema,
  ItemDetailSchema,
  ItemImageSchema,
  LiveItemsSchema,
  UsageWindowSchema,
  UsageSnapshotSchema,
  UsageCreditsSchema,
  UsageResetCreditsSchema,
  UsageWindowScopeSchema,
  RuntimeStatusSchema,
  HqResponseSchema,
  ErrorKindSchema,
  IpcRequestSchema,
  IpcResponseSchema,
} from './types.js';

// provider identity and capability discovery
export {
  ProviderIdSchema,
  ProviderCapabilitySchema,
  ProviderCapabilitySetSchema,
  ProviderCapabilitiesSchema,
  ProviderStatusSchema,
} from './providers/index.js';
export type {
  IProviderId,
  IProviderCapability,
  IProviderCapabilitySet,
  IProviderCapabilities,
  IProviderStatus,
} from './providers/index.js';
export type {
  IHqRequest,
  IHqRequestInput,
  ISessionTerminal,
  IThreadSummary,
  IActiveSessions,
  IThreadsPage,
  IActivity,
  IHistoryFile,
  IHistoryItem,
  IItemImageMediaType,
  IItemDetail,
  IItemImage,
  IUsageSnapshot,
  IUsageCredits,
  IUsageResetCredits,
  IUsageWindowScope,
  IRuntimeStatus,
  IHqResponse,
  IHqResponseOf,
  IErrorKind,
  IIpcResponse,
} from './types.js';

// native identities
export { NativeLineageSchema } from './identities/index.js';
export type { INativeLineage } from './identities/index.js';

// native model discovery
export {
  ProviderModelSchema,
  ProviderModelsRequestSchema,
  ProviderModelPageSchema,
} from './models/index.js';
export type { IProviderModel, IProviderModelsRequest, IProviderModelPage } from './models/index.js';

// managed control and durable delivery
export {
  PreparedInputSchema,
  ActionCommandSchema,
  ActionEnvelopeSchema,
  ActionReceiptSchema,
  ActionSummarySchema,
  ActionWaitSchema,
  ManagedThreadSchema,
  NativeApprovalSchema,
  NativeApprovalSummarySchema,
  ApprovalPresentationSchema,
  NativeElicitationSchema,
} from './actions/index.js';
export type {
  IPreparedInput,
  IActionCommand,
  IActionEnvelope,
  IActionReceipt,
  IActionPhase,
  IActionSummary,
  IActionWait,
  IManagedThread,
  INativeApproval,
  INativeApprovalSummary,
  IApprovalPresentation,
  INativeElicitation,
} from './actions/index.js';

// native skills and explicit message input
export {
  SkillIdSchema,
  NativeSkillInputSchema,
  SkillSchema,
  SkillPageSchema,
  MessageInputSchema,
} from './skills/index.js';
export type { INativeSkillInput, ISkill, ISkillPage, IMessageInput } from './skills/index.js';

// authenticated host actions
export {
  BrowserCommandSchema,
  BrowserActionSchema,
  BrowserReceiptSchema,
} from './browser/index.js';
export type { IBrowserAction, IBrowserReceipt } from './browser/index.js';

// native session configuration
export {
  TurnSettingsSchema,
  SessionSettingsSchema,
  ConfigurationRequestSchema,
  ConfigurationChoiceSchema,
  SessionConfigurationSchema,
} from './configuration/index.js';
export type {
  ITurnSettings,
  ISessionSettings,
  IConfigurationRequest,
  IConfigurationChoice,
  ISessionConfiguration,
} from './configuration/index.js';

// bounded host views
export { BrowserThreadDetailSchema } from './browser/index.js';

// bounded file inputs and complete native results
export {
  InputFileSchema,
  BoundInputFileSchema,
  MAX_INPUT_FILES,
  MAX_INPUT_FILE_BYTES,
  MAX_TEXT_FILE_BYTES,
} from './inputs/index.js';
export type { IInputFile, IBoundInputFile } from './inputs/index.js';
export {
  MAX_RESULT_BYTES,
  OutputSchemaSchema,
  TurnUsageSchema,
  TurnErrorSchema,
  TurnResultSchema,
} from './results/index.js';
export type { IOutputSchema, ITurnUsage, ITurnResult, ITurnError } from './results/index.js';

// bounded historical evidence
export {
  EvidenceRequestSchema,
  EvidencePageSchema,
  EvidenceItemSchema,
  HistoryProvenanceSchema,
} from './evidence/index.js';
export type {
  IEvidenceRequest,
  IEvidencePage,
  IEvidenceItem,
  IHistoryProvenance,
} from './evidence/index.js';

// session states and transitions
export {
  SessionStateSchema,
  SessionTransitionReasonSchema,
  SessionTransitionSchema,
  SessionTransitionPageSchema,
  ObservationPaceSchema,
} from './sessions/index.js';
export type {
  ISessionState,
  ISessionTransitionReason,
  ISessionTransition,
  IObservationPace,
} from './sessions/index.js';

// machine-wide jg-locks locks
export { LockStateSchema, LocksSchema } from './locks/index.js';
export type { ILockState, ILocks } from './locks/index.js';
