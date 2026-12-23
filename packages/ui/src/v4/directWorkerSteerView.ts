// Ticket 05 Pass 5B-2：Worker 行与 Composer 目标横幅共享的只读展示视图。
// 标签由 SessionPane 按当前 locale 生成；组件不自行推断投递成功或重建目标身份。
import type { DirectWorkerSteerCancellation } from "@/v4/directWorkerSteerLedger.js";

export type DirectWorkerSteerViewKind =
  | "sending"
  | "accepted"
  | "staleGeneration"
  | "noReceiver"
  | "completed"
  | "cancellationUnconfirmed"
  | "unknown"
  | "rejected";

export interface DirectWorkerSteerRowState {
  kind: DirectWorkerSteerViewKind;
  delivery?: "steered" | "queued";
  label: string;
  detail?: string;
  cancellation?: DirectWorkerSteerCancellation;
  cancellationStatus?: string;
  commandId?: string;
  querying?: boolean;
  canStopWhole?: boolean;
  stopWholePending?: boolean;
  replayed?: boolean;
}

export interface DirectWorkerSteerBannerState {
  targetTitle: string;
  targetAgentId: string;
  targetExecutionId: string;
  targetStale: boolean;
  label: string;
  statusLabel?: string;
  statusDetail?: string;
  stateKind: DirectWorkerSteerViewKind | "selected";
  cancellationStatus?: string;
  canClear: boolean;
  onClear?: () => void;
  canStopWhole?: boolean;
  stopWholePending?: boolean;
  onStopWhole?: () => void;
  commandId?: string;
  querying?: boolean;
  onQuery?: () => void;
}
