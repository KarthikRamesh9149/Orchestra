import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { ClientWorkspacePage } from "./ClientWorkspacePage";

const signOut = vi.hoisted(() => vi.fn());
vi.mock("../context/AuthContext", () => ({
  useAuth: () => ({ activeProject: { name: "Client project" }, user: { email: "client@example.test" }, signOut }),
}));

it("shows a retry after failed client sign-out and prevents concurrent attempts", async () => {
  const user = userEvent.setup();
  let reject!: (error: Error) => void;
  signOut.mockImplementationOnce(() => new Promise((_resolve, fail) => {reject = fail;})).mockResolvedValueOnce(undefined);
  render(<MemoryRouter><ClientWorkspacePage /></MemoryRouter>);
  await user.click(screen.getByRole("button", {name:"Log out"}));
  expect(screen.getByRole("button", {name:"Logging out…"})).toBeDisabled();
  expect(screen.getByRole("button", {name:"Choose another workspace"})).toBeDisabled();
  await act(async () => reject(new Error("Upstream detail")));
  expect(screen.getByRole("alert")).toHaveTextContent("Sign-out was not confirmed");
  expect(screen.getByRole("alert")).not.toHaveTextContent("Upstream detail");
  expect(screen.getByRole("heading", {name:"Client project"})).toBeVisible();
  await user.click(screen.getByRole("button", {name:"Try logging out again"}));
  expect(signOut).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});
