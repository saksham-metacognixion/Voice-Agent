import { AppError } from '../../common/errors/app-error';
import type { WorkspaceContext } from '../auth';
import type { PlatformConfigService } from '../config';

/** Every Leads route answers `403 LEADS_DISABLED` while the workspace's `leads` flag is off (ADR 0053 §6). */
export async function assertLeadsEnabled(config: PlatformConfigService, ctx: WorkspaceContext): Promise<void> {
  const flags = await config.flagsFor(ctx.workspaceId);
  if (flags.flags.leads !== true) throw new AppError('LEADS_DISABLED', 'Leads is not available for this workspace yet.');
}
