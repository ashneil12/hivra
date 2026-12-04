export type HostLoginCommand =
  | { kind: "bash-stdin" }
  | { kind: "base64-script"; encodedScript: string };

/** One host script run. `loginCommand`/`loginInput` are the SSH command and
 * stdin; `script`/`stdin` are what the sudo transport frames instead. */
export type HostInvocation = {
  loginCommand: HostLoginCommand;
  loginInput: string;
  script: string;
  stdin: string;
};

export function formatHostLoginCommand(loginCommand: HostLoginCommand): string {
  if (loginCommand.kind === "bash-stdin") {
    return "bash -s";
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(loginCommand.encodedScript)) {
    throw new Error("Invalid encoded Proxmox host script");
  }
  return `/bin/bash -c "$(printf '%s' '${loginCommand.encodedScript}' | /usr/bin/base64 --decode)"`;
}
