import { expect, it, vi } from "vitest";
import { downloadDeepResearchReport } from "./api";
import { apiBlob } from "./api/client";

vi.mock("./api/client",async original=>({
  ...await original<typeof import("./api/client")>(), apiBlob:vi.fn()
}));

it("cannot publish a late report after its request scope is withdrawn",async()=>{
  const controller=new AbortController();
  const create=vi.spyOn(URL,"createObjectURL").mockReturnValue("blob:synthetic-report");
  const click=vi.spyOn(HTMLAnchorElement.prototype,"click").mockImplementation(()=>undefined);
  vi.spyOn(URL,"revokeObjectURL").mockImplementation(()=>undefined);
  vi.mocked(apiBlob).mockImplementationOnce(async()=>{
    controller.abort();
    return {blob:new Blob(["Synthetic report"]),filename:"synthetic.pdf"};
  });
  await expect(downloadDeepResearchReport("project","run","pdf",controller.signal)).rejects.toMatchObject({name:"AbortError"});
  expect(create).not.toHaveBeenCalled();
  expect(click).not.toHaveBeenCalled();
});
