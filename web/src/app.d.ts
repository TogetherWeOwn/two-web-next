import type { RenderTransitionRefusal } from "../../src/admin/error-pages";
import type { RenderEventEditorRefusal } from "../../src/admin/event-editor-refusal";
import type { Env as AppEnv } from "../../src/env";
import type { KitHomePanels } from "../../src/kit-home-panels";
import type { KitLocals } from "../../src/kit-session";
import type { EventGoneModel, EventMissingModel } from "../../src/kit-event-states";
import type { KitProfileWriteDraft } from "../../src/profiles/kit-write";
import type { RecoveryModel } from "../../src/recovery-outcome";

declare global {
  namespace Cloudflare {
    interface Env extends AppEnv {}
  }
  namespace App {
    interface Locals {
      session?: KitLocals["session"];
      status?: KitLocals["status"];
      returnTo?: KitLocals["returnTo"];
      joinResult?: KitLocals["joinResult"];
      expiredWrite?: KitLocals["expiredWrite"];
      homePanels?: KitHomePanels;
      restoredWrite?: boolean;
      recovery?: RecoveryModel;
      requestId?: string;
      dealsLinked?: boolean;
      runAdminForm?: () => Promise<never>;
      runAdminCancel?: (renderRefusal: RenderTransitionRefusal) => Promise<Response>;
      runAdminEventEditorAction?: (renderRefusal: RenderEventEditorRefusal) => Promise<Response>;
      runAdminFeaturedAction?: () => Promise<Response>;
      runAdminRsvpForm?: () => Promise<Response>;
      profileWriteDraft?: KitProfileWriteDraft;
      profileWriteResponse?: Response;
    }
    interface Error {
      message: string;
      gone?: EventGoneModel;
      missing?: EventMissingModel;
      offerUnavailable?: true;
    }
  }
}

export {};
