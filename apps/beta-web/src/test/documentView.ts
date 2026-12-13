import { http, HttpResponse } from "msw";
import { onTestFinished } from "vitest";
import { useWorkspaceStore } from "../store/workspaceStore";
import { server } from "./server";

// Mount the same workspace and reader endpoint used when a source link opens.
// Only this test's document is available. A wrong id has no matching handler.
export function serveDocumentView(projectId: string, documentId: string, anchorId: string, text: string) {
  const previous = useWorkspaceStore.getState().activeProjectId;
  useWorkspaceStore.setState({ activeProjectId: projectId });
  onTestFinished(() => useWorkspaceStore.setState({ activeProjectId: previous }));
  const queries: string[] = [];
  server.use(http.get(`http://localhost:3000/v1/projects/${projectId}/documents/${documentId}/view`, ({ request }) => {
    queries.push(new URL(request.url).search);
    return HttpResponse.json({
      data: {
        document: { id: documentId, projectId, title: "Source document", currentVersionId: "version-1" },
        version: { id: "version-1", parseRevision: 1, fileName: "source.pdf", mimeType: "application/pdf", status: "ready" },
        sections: [{ sectionId: "section-1", anchorId, pageNumber: 1, text, citationLabel: "Launch plan" }],
      },
      meta: null,
      error: null,
    });
  }));
  return queries;
}
