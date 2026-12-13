import {act, render, screen, waitFor} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {MemoryRouter, Link} from "react-router-dom";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {LinkedEvidence} from "./LinkedEvidence";

const api = vi.hoisted(() => vi.fn());
vi.mock("../../lib/api/client", () => ({apiJson: api}));
vi.mock("../../context/AuthContext", () => ({useAuth: () => ({activeProject:{id:"p", projectRole:"manager"},user:{id:"a"}})}));

const message = {id:"m",senderLabel:"Ari",bodyText:"Agreed at launch."};
const thread = {id:"t", subject:"Launch plan"};
const open = (path:string) => render(<MemoryRouter initialEntries={[path]}>
  <Link to="/memory?thread=t&message=m">Other source</Link>
  <LinkedEvidence><p>Generic screen</p></LinkedEvidence>
</MemoryRouter>);

describe("Exact project citations", () => {
  beforeEach(() => api.mockReset());

  it.each([
    ["/memory?message=m&thread=t","messages/m",{thread,message},"Launch plan","Agreed at launch."],
    ["/memory?thread=t","threads/t",{thread,messages:[message]},"Launch plan","Agreed at launch."],
    ["/memory?file=f&source=google_drive","connectors/google-drive/files?limit=100",[{id:"f",projectId:"p",name:"Proposal",mimeType:"application/pdf"}],"Proposal","application/pdf"],
    ["/settings?section=integrations&connector=v","editor-connectors/vscode/status",{connectors:[{id:"v",connectorType:"vscode",status:"active",label:"Editor",tokenPrefix:"Secret field"}]},"Editor","active"],
    ["/dashboard?responsibility=r","responsibilities/r",{id:"r",projectId:"p",title:"Rollout",assigneeName:"Rin"},"Rollout","Rin"],
    ["/dashboard?subscription=s","subscriptions",[{id:"s",name:"Analytics",category:"Data"}],"Analytics","Data"],
    ["/dashboard?context=c","context/c",{id:"c",projectId:"p",title:"Notes",body:"Context body"},"Notes","Context body"],
    ["/dashboard?diagram=d","diagrams/d",{id:"d",projectId:"p",title:"Flow",description:"Plan A"},"Flow","Plan A"],
    ["/dashboard?brainNode=n&brainVersion=v","brain/graph/current",{artifact:{id:"v"},nodes:[{id:"n",artifactVersionId:"v",title:"Pilot",summary:"Start small"}]},"Pilot","Start small"],
    ["/dashboard?codingRequirements=c","coding-requirements/current",{id:"c",projectId:"p",reviewStatus:"draft",payload:{modules:[]}},"Coding requirements","draft"],
  ] as const)("reads and focuses the authorized item at %s",async (path,endpoint,result,heading,body) => {
    api.mockResolvedValue(result);
    open(path);
    const title = await screen.findByRole("heading",{name:heading});
    expect(title).toHaveFocus();
    expect(screen.getByRole("article")).toHaveTextContent(body);
    expect(document.body).not.toHaveTextContent(/Generic screen|Secret field/);
    expect(api).toHaveBeenCalledWith("/v1/projects/p/"+endpoint,{cache:"no-store",signal:expect.any(AbortSignal)});
  });

  it.each([
    ["/memory?thread=t&message=m",{thread:{...thread,id:"other"},message}],
    ["/memory?message=m",{thread,message:{...message, withheld:true}}],
    ["/memory?message=m",{thread,message:{...message, isDeletedByProvider:true}}],
    ["/dashboard?brainNode=n&brainVersion=v",{artifact:{id:"other"},nodes:[{id:"n",title:"Secret"}]}],
    ["/dashboard?context=c",{id:"c",projectId:"other",title:"Secret"}],
    ["/dashboard?subscription=s",[{id:"s",name:"Secret"},{id:"s",name:"Duplicate"}]],
    ["/settings?connector=v",{connectors:[{id:"v",available:false,label:"Secret",connectorType:"vscode"}]}],
    ["/memory?file=f&thread=t",null],
    ["/dashboard?context=..",null],
    ["/dashboard?context=c&context=d",null],
    ["/dashboard?githubEvidence=old",null],
    ["/dashboard?filter=snapshot&value=old",null],
  ] as const)("reports unavailable without substituting another item at %s",async (path,result) => {
    api.mockResolvedValue(result);
    open(path);
    const title = await screen.findByRole("heading",{name:/unavailable/});
    expect(title).toHaveFocus();
    expect(document.body).not.toHaveTextContent(/Generic screen|Secret|Agreed at launch|Launch plan/);
    if (!result) expect(api).not.toHaveBeenCalled();
  });

  it("drops an earlier response after navigation, hides backend error detail, and retries the same record", async () => {
    let complete!: (value:unknown) => void;
    api.mockImplementationOnce(() => new Promise(resolve => {complete=resolve;}))
      .mockRejectedValueOnce(new Error("Secret internal detail")).mockResolvedValue({thread,message});
    open("/dashboard?context=a");
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    await userEvent.click(screen.getByRole("link",{name:"Other source"}));
    await screen.findByRole("alert");
    expect(api.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () => complete({id:"a",projectId:"p",title:"Secret stale context"}));
    expect(document.body).not.toHaveTextContent(/Secret/);
    await userEvent.click(screen.getByRole("button",{name:"Try again"}));
    expect(await screen.findByRole("heading",{name:"Launch plan"})).toHaveFocus();
  });
});
