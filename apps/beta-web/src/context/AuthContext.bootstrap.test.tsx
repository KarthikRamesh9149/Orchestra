import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { AuthProvider, useAuth } from "./AuthContext";
import { clearAuth } from "../lib/api/auth";
import { server } from "../test/server";
import { useChatStore } from "../store/chatStore";
import { useWorkspaceStore } from "../store/workspaceStore";
import userEvent from "@testing-library/user-event";

const base = "http://localhost:3000";
const user = { id: "new-user", orgId: "new-org", displayName: "New user", email: "new@example.invalid", globalRole: "member", workspaceRoleDefault: "manager" };
let auth: ReturnType<typeof useAuth>;
function Consumer() { auth = useAuth(); return <div>{auth.status}:{auth.user?.id}</div>; }
beforeEach(() => clearAuth());
afterEach(()=>{delete window.orchestraShared;delete window.orchestra;sessionStorage.removeItem("orchestra.logoutPending");});

it("keeps the workspace locked through first use and denial, then resumes from one explicit retry", async () => {
  const status = vi.fn().mockResolvedValue({ state: "locked", keychain: "request" });
  const unlockKeychain = vi.fn()
    .mockImplementationOnce(async () => { status.mockResolvedValue({ state: "locked", keychain: "retry" }); })
    .mockImplementationOnce(async () => { status.mockResolvedValue({ state: "ready" }); });
  const bootstrap = vi.fn(async () => ({ ok: true, data: { user, workspaces: [] } }));
  window.orchestra = { status, unlockKeychain, bootstrap, completeOnboarding: vi.fn() };
  render(<AuthProvider><Consumer/></AuthProvider>);
  const keyboard = userEvent.setup();
  expect(await screen.findByRole("heading", { name: "Protect your local workspace" })).toHaveFocus();
  expect(unlockKeychain).not.toHaveBeenCalled();
  await keyboard.tab();
  expect(screen.getByRole("button", { name: "Continue to Keychain" })).toHaveFocus();
  await keyboard.keyboard("{Enter}");
  expect(screen.getByRole("heading")).toHaveTextContent("Waiting for macOS Keychain");
  expect(screen.queryByRole("button")).toBeNull();
  const retry = await screen.findByRole("button", { name: "Retry Keychain access" });
  expect(unlockKeychain).toHaveBeenCalledOnce();
  expect(bootstrap).not.toHaveBeenCalled();
  expect(screen.queryByText("authenticated:new-user")).toBeNull();
  await keyboard.click(retry);
  expect(await screen.findByText("authenticated:new-user")).toBeVisible();
  expect(bootstrap).toHaveBeenCalledOnce();
  expect(unlockKeychain).toHaveBeenCalledTimes(2);
});

it("leaves the Keychain screen as soon as the engine starts, keeping authenticated views closed", async () => {
  let ready!: (value: { state: string }) => void;
  const delayed = new Promise<{ state: string }>(resolve => { ready = resolve; });
  const status = vi.fn().mockResolvedValueOnce({ state: "starting", keychain: "waiting" })
    .mockResolvedValueOnce({ state: "starting" }).mockReturnValue(delayed);
  const bootstrap = vi.fn(async () => ({ ok: true, data: { user, workspaces: [] } }));
  window.orchestra = { status, unlockKeychain: vi.fn(), bootstrap, completeOnboarding: vi.fn() };
  render(<AuthProvider><Consumer/></AuthProvider>);
  expect(await screen.findByRole("heading", { name: "Waiting for macOS Keychain" })).toBeVisible();
  expect(await screen.findByText("loading:")).toBeVisible();
  expect(screen.queryByRole("heading")).toBeNull();
  expect(bootstrap).not.toHaveBeenCalled();
  ready({ state: "ready" });
  expect(await screen.findByText("authenticated:new-user")).toBeVisible();
});

it("shows how to finish quitting while macOS still owns a prompt, without requesting credentials again", async () => {
  const status = vi.fn().mockResolvedValueOnce({ state: "starting", keychain: "waiting" })
    .mockResolvedValue({ state: "stopping", keychain: "quitting" });
  const unlockKeychain = vi.fn(), bootstrap = vi.fn();
  window.orchestra = { status, unlockKeychain, bootstrap, completeOnboarding: vi.fn() };
  render(<AuthProvider><Consumer/></AuthProvider>);
  expect(await screen.findByRole("heading", { name: "Finish quitting Orchestra" })).toHaveFocus();
  expect(screen.getByRole("status")).toHaveTextContent("decline");
  expect(screen.queryByRole("button")).toBeNull();
  expect(unlockKeychain).not.toHaveBeenCalled();
  expect(bootstrap).not.toHaveBeenCalled();
});

it.each(["mac-keychain", "system-credentials"] as const)("gives a closed %s startup a safe exit without offering an ineffective reconnect", async recovery=>{
 let calls=0;
 window.orchestra={
  status: async()=>({state:"failed",recovery,message:"Private native diagnostic"}),
  bootstrap:async()=>{calls++;return {ok:false};},
  completeOnboarding:async()=>({ok:false})
 };
 render(<AuthProvider><Consumer/></AuthProvider>);
 const title=await screen.findByRole("heading",{level:1,name:"Orchestra needs access to protected credentials"});
 expect(title).toHaveFocus();
 expect(screen.getByRole("alert")).toHaveTextContent(recovery==="mac-keychain"?"macOS Keychain":"system credentials");
 expect(screen.getByRole("list")).toHaveTextContent("Quit Orchestra");
 expect(screen.getByRole("list")).toHaveTextContent("original");
 expect(screen.queryByText("Private native diagnostic")).toBeNull();
 expect(screen.queryByRole("button",{name:"Retry connection"})).toBeNull();
 expect(screen.queryByText("authenticated:new-user")).toBeNull();
 expect(calls).toBe(0);
});

it('keeps the authoritative server and return-to-local action visible when bootstrap is unavailable',async()=>{
 window.orchestraShared={connection:{id:'test',name:'Synthetic team',origin:'https://test.invalid',serverId:'test'},close:async()=>{},copyText:async()=>({ok:true})};
 server.use(http.get(`${base}/v1/auth/csrf`,()=>HttpResponse.json({data:{csrfToken:'csrf'}})),http.post(`${base}/v1/auth/bootstrap`,()=>HttpResponse.json({error:{code:'shared_request_failed',message:'Server offline'}},{status:503})));
 render(<AuthProvider><Consumer/></AuthProvider>);await screen.findByRole('alert');
 expect(screen.getByRole('complementary',{name:'Connected team server'})).toHaveTextContent('https://test.invalid');
 expect(screen.getByRole('button',{name:'Return to local'})).toBeInTheDocument();
 expect(screen.getByRole('button',{name:'Retry connection'})).toBeInTheDocument();
});

it('keeps the shared grant and private draft for retry while removing every authenticated view',async()=>{
 window.orchestraShared={connection:{id:'test',name:'Test server',origin:'https://test.invalid',serverId:'test'},close:async()=>{},copyText:async()=>({ok:true})};
 server.use(
  http.get(`${base}/v1/auth/csrf`,()=>HttpResponse.json({data:{csrfToken:'csrf'}})),
  http.post(`${base}/v1/auth/bootstrap`,()=>HttpResponse.json({data:{user,workspaces:[]}})),
  http.post(`${base}/v1/auth/logout`,()=>HttpResponse.json({error:{code:'shared_request_failed',message:'Sign-out was not confirmed'}},{status:503}))
 );
 render(<AuthProvider><Consumer/></AuthProvider>);
 await screen.findByText('authenticated:new-user');
 useChatStore.getState().setDraft("project", null, "Keep private");
 await act(async()=>{await expect(auth.signOut()).rejects.toThrow('Sign-out was not confirmed');});
 expect(screen.queryByText('authenticated:new-user')).toBeNull();
 expect(screen.queryByText("anonymous:")).toBeNull();
 expect(screen.getByRole("button", {name:"Retry sign-out"})).toHaveFocus();
 expect(useChatStore.getState().drafts["project:new"]).toBe("Keep private");
 expect(useWorkspaceStore.getState().profileEmail).toBe(user.email);
 expect(sessionStorage.getItem("orchestra.logoutPending")).toBe("1");
 await expect(auth.selectProject("project")).rejects.toThrow("Finish signing out");
 await expect(auth.createWorkspace({name:"Wrong session"})).rejects.toThrow("Finish signing out");
 await expect(auth.refreshProjects()).resolves.toEqual([]);
 server.use(http.post(`${base}/v1/auth/logout`,()=>HttpResponse.json({data:{ok:true}})));
 await userEvent.click(screen.getByRole("button", {name:"Retry sign-out"}));
 await screen.findByText("anonymous:");
 expect(useChatStore.getState().drafts).toEqual({});
 expect(useWorkspaceStore.getState().profileEmail).toBe("");
 expect(sessionStorage.getItem("orchestra.logoutPending")).toBeNull();
});

const shared = () => {
 window.orchestraShared={connection:{id:'test',name:'Test server',origin:'https://test.invalid',serverId:'test'},close:async()=>{},copyText:async()=>({ok:true})};
};

it("keeps the server identity and local exit reachable while checking a reopened shared window", async () => {
 shared();
 let waiting!: () => void, release!: () => void;
 const started = new Promise<void>(resolve => {waiting=resolve;});
 const finish = new Promise<void>(resolve => {release=resolve;});
 server.use(
  http.get(base+"/v1/auth/csrf",()=>HttpResponse.json({data:{csrfToken:"csrf"}})),
  http.post(base+"/v1/auth/bootstrap",async()=>{
   waiting();
   await finish;
   return HttpResponse.json({error:{code:"shared_logout_pending",message:"Private detail"}},{status:409});
  })
 );
 render(<AuthProvider><Consumer/></AuthProvider>);
 try {
  await started;
  expect(screen.getByRole("status")).toHaveTextContent("Checking your shared session");
  expect(screen.getByRole("complementary",{name:"Connected team server"})).toHaveTextContent("https://test.invalid");
  expect(screen.getByRole("button",{name:"Return to local"})).toBeVisible();
  expect(screen.queryByText(/loading:|anonymous:|authenticated:new-user/)).toBeNull();
 } finally { release(); }
 expect(await screen.findByRole("alert")).toHaveTextContent("Sign-out was not confirmed");
 expect(screen.getByRole("button",{name:"Retry sign-out"})).toHaveFocus();
});

it("masks the workspace while a shared logout is unresolved and after a lost response or explicit refusal", async () => {
 shared();
 let started!: () => void, release!: () => void;
 const received = new Promise<void>(resolve => {started=resolve;});
 const deferred = new Promise<void>(resolve => {release=resolve;});
 let calls=0;
 server.use(
  http.get(base+"/v1/auth/csrf",()=>HttpResponse.json({data:{csrfToken:"csrf"}})),
  http.post(base+"/v1/auth/bootstrap",()=>HttpResponse.json({data:{user,workspaces:[]}})),
  http.post(base+"/v1/auth/logout",async()=>{
   if(++calls===1){started();await deferred;return HttpResponse.error();}
   return HttpResponse.json({error:{code:"forbidden",message:"Sensitive server details"}},{status:403});
  })
 );
 render(<AuthProvider><Consumer/></AuthProvider>);
 await screen.findByText("authenticated:new-user");
 let request!: Promise<unknown>;
 await act(async()=>{request=auth.signOut().catch(error=>error);await received;});
 expect(screen.getByRole("status")).toHaveTextContent("Signing out");
 expect(screen.queryByText("authenticated:new-user")).toBeNull();
 expect(screen.queryByRole("button")).toBeNull();
 await act(async()=>{release();await request;});
 expect(screen.getByRole("alert")).toHaveTextContent("Sign-out was not confirmed");
 await userEvent.click(screen.getByRole("button",{name:"Retry sign-out"}));
 await screen.findByRole("alert");
 expect(screen.queryByText(/Sensitive|authenticated:new-user|anonymous:/)).toBeNull();
 expect(calls).toBe(2);
});

it.each(["shared_session_required", "shared_session_expired"])("reopens a locked shared window and recognizes %s only on the retry", async code => {
 shared();
 expect(sessionStorage.getItem("orchestra.logoutPending")).toBeNull();
 let calls = 0;
 server.use(
  http.get(base+"/v1/auth/csrf",()=>HttpResponse.json({data:{csrfToken:"csrf"}})),
  http.post(base+"/v1/auth/bootstrap",()=>{calls++; return HttpResponse.json({error:{code:"shared_logout_pending",message:"Private detail"}},{status:409});}),
  http.post(base+"/v1/auth/logout",()=>HttpResponse.json({error:{code,message:"Sign in again"}},{status:401}))
 );
 const first = render(<AuthProvider><Consumer/></AuthProvider>);
 await screen.findByRole("alert");
 expect(screen.queryByText(/Private detail|anonymous:|authenticated:new-user/)).toBeNull();
 expect(screen.getByRole("button",{name:"Return to local"})).toBeVisible();
 expect(screen.queryByRole("button",{name:"Retry connection"})).toBeNull();
 first.unmount();
 render(<AuthProvider><Consumer/></AuthProvider>);
 expect(screen.getByRole("alert")).toHaveTextContent("Sign-out was not confirmed");
 expect(calls).toBe(1);
 await userEvent.click(screen.getByRole("button",{name:"Retry sign-out"}));
 await screen.findByText("anonymous:");
 expect(sessionStorage.getItem("orchestra.logoutPending")).toBeNull();
});

it("keeps cookie sessions masked through positive and unavailable checks until the server confirms expiry", async () => {
 sessionStorage.setItem("orchestra.logoutPending","1");
 let response=200;
 server.use(
  http.get(base+"/v1/auth/csrf",()=>HttpResponse.json({data:{csrfToken:"csrf"}})),
  http.post(base+"/v1/auth/bootstrap",()=>response===200?HttpResponse.json({data:{user,workspaces:[]}}):
    HttpResponse.json({error:{code:"unavailable",message:"Sensitive diagnostic"}},{status:response}))
 );
 render(<AuthProvider><Consumer/></AuthProvider>);
 for(const status of [200,403,503,401]) {
  response=status;
  await userEvent.click(screen.getByRole("button",{name:"Check session"}));
  if(status===401) break;
  expect(await screen.findByRole("alert")).toHaveTextContent(status===200?"Your session is still active":"couldn’t check");
  expect(screen.queryByText(/authenticated:new-user|Sensitive diagnostic|anonymous:/)).toBeNull();
 }
 await screen.findByText("anonymous:");
 expect(sessionStorage.getItem("orchestra.logoutPending")).toBeNull();
});

it.each([200, 503])("ignores old startup %s after logout and a newer sign-in", async (status) => {
  let started!: () => void;
  const received = new Promise<void>(resolve => { started = resolve; });
  let release!: () => void;
  const deferred = new Promise<void>(resolve => { release = resolve; });
  server.use(
    http.get(`${base}/v1/auth/csrf`, () => HttpResponse.json({ data: { csrfToken: "csrf" } })),
    http.post(`${base}/v1/auth/bootstrap`, async () => {
      started(); await deferred;
      return HttpResponse.json(status === 200 ? { data: { user: { ...user, id: "old-user" }, workspaces: [] } } : { error: { code: "unavailable", message: "Old error" } }, { status });
    }),
    http.post(`${base}/v1/auth/logout`, () => HttpResponse.json({ data: { ok: true } })),
    http.post(`${base}/v1/auth/login`, () => HttpResponse.json({ data: { user } })),
    http.get(`${base}/v1/me/workspaces`, () => HttpResponse.json({ data: [] }))
  );
  render(<AuthProvider><Consumer /></AuthProvider>);
  await received;
  await act(async () => { await auth.signOut(); });
  await act(async () => { await auth.signIn({ email: user.email, password: "synthetic-password" }); });
  expect(screen.getByText("authenticated:new-user")).toBeInTheDocument();
  await act(async () => { release(); await deferred; });
  await waitFor(() => expect(auth.status).toBe("authenticated"));
  expect(auth.user?.id).toBe("new-user");
  expect(auth.error).toBeNull();
});
