export interface AttachmentFileAssociationGroup {
  name: string;
  extensions: string[];
}

export const ATTACHMENT_FILE_ASSOCIATION_GROUPS: readonly AttachmentFileAssociationGroup[];
export const WINDOWS_HKLM_RESTORE_CANDIDATES: Readonly<
  Record<string, readonly string[]>
>;
export function buildAttachmentFileAssociations(productName: string): Array<{
  ext: string[];
  name: string;
  role: "Viewer";
  rank: "Alternate";
}>;
export function buildWindowsAttachmentProgId(
  appId: string,
  groupName: string,
): string;
export function buildLegacyDirtyFileAssociationNames(
  groupName: string,
): string[];
export function hasAttachmentFileAssociationExtension(path: string): boolean;
export function renderWindowsAttachmentFileAssociationsNsh(): string;
