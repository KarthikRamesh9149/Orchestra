import type { FastifyPluginAsync } from "fastify";
import { internalAuthGuard } from "../../app/auth.js";
import { internalProjectRead, verifyInternalProjectRead } from "../dashboard/internal-project-read.js";
import type { TruthInboxItem } from "./truth-inbox.types.js";
import {
  truthInboxActionBodySchema,
  truthInboxActionParamsSchema,
  truthInboxItemParamsSchema,
  truthInboxListQuerySchema,
  truthInboxProjectParamsSchema
} from "./truth-inbox.schemas.js";

const actorFrom = (request: { authUser?: { userId: string; orgId: string } }) => ({
  userId: request.authUser!.userId,
  orgId: request.authUser!.orgId
});

// Suggestion clocks are generated on each detector pass. All evidence,
// access decisions, editable revisions, membership, counts and cursors
// remain part of the comparison, including the packet's indirect sources.
function comparableItem(item: TruthInboxItem) {
  return item.sourceType === "suggestion" ? { ...item, createdAt: undefined, updatedAt: undefined } : item;
}

export const registerTruthInboxRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    "/projects/:projectId/truth-inbox",
    internalProjectRead(async (request) => {
      const params = truthInboxProjectParamsSchema.parse(request.params);
      const query = truthInboxListQuerySchema.parse(request.query ?? {});
      const data = await request.appContext.services.truthInboxService.list(params.projectId, actorFrom(request), query);
      return { data, meta: null, error: null };
    }, ({ data }) => ({ ...data, generatedAt: undefined, items: data.items.map(comparableItem) }))
  );

  app.get(
    "/projects/:projectId/truth-inbox/:itemId",
    internalProjectRead(async (request) => {
      const params = truthInboxItemParamsSchema.parse(request.params);
      const data = await request.appContext.services.truthInboxService.get(params.projectId, params.itemId, actorFrom(request));
      return { data, meta: null, error: null };
    }, ({ data }) => comparableItem(data))
  );

  app.get(
    "/projects/:projectId/truth-inbox/:itemId/packet",
    internalProjectRead(async (request) => {
      const params = truthInboxItemParamsSchema.parse(request.params);
      const data = await request.appContext.services.truthChangePacketService.get(params.projectId, params.itemId, actorFrom(request));
      return { data, meta: null, error: null };
    }, ({ data }) => ({
      ...data, item: comparableItem(data.item), generatedAt: undefined,
      impactMap: { ...data.impactMap, generatedAt: undefined }
    }))
  );

  app.post(
    "/projects/:projectId/truth-inbox/:itemId/actions/:action",
    internalAuthGuard(async (request) => {
      const params = truthInboxActionParamsSchema.parse(request.params);
      const body = truthInboxActionBodySchema.parse(request.body ?? {});
      const actor = { ...actorFrom(request), grant: request.projectAuthorization };
      const service = request.appContext.services.truthInboxService;
      const data = await service.act(params.projectId, params.itemId, params.action, actor, body);
      // A retry here can repeat only the verification, never the write.
      return verifyInternalProjectRead(request, async () => {
        await service.verifyDelivery(params.projectId, actor, data);
        return { data, meta: null, error: null };
      });
    })
  );
};
