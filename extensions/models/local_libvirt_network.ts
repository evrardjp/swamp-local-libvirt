// deno-lint-ignore-file no-explicit-any
import { z } from "npm:zod@4";

async function virshRaw(
  uri: string,
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  // @ts-ignore: Deno global available at bundle runtime
  const proc = new Deno.Command("virsh", {
    args,
    env: { ...Deno.env.toObject(), LIBVIRT_DEFAULT_URI: uri },
    stdout: "piped",
    stderr: "piped",
  });
  const result = await proc.output();
  return {
    code: result.code,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

async function virsh(
  uri: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  const r = await virshRaw(uri, args);
  if (r.code !== 0) {
    throw new Error(
      `virsh ${args[0]} failed (exit ${r.code}): ${r.stderr.slice(-500)}`,
    );
  }
  return r;
}

const GlobalArgsSchema = z.object({
  uri: z.string().default("qemu:///system").describe("Libvirt connection URI"),
});

const NetworkSchema = z.object({
  name: z.string(),
  uuid: z.string(),
  state: z.string(),
  autostart: z.string(),
  persistent: z.string(),
  bridge: z.string(),
});

const NetworkListSchema = z.object({
  uri: z.string(),
  networks: z.array(NetworkSchema),
  count: z.number(),
  timestamp: z.string(),
});

const NetworkDetailSchema = z.object({
  name: z.string(),
  uuid: z.string(),
  state: z.string(),
  autostart: z.string(),
  persistent: z.string(),
  bridge: z.string(),
  xml: z.string(),
  timestamp: z.string(),
});

const DhcpLeaseSchema = z.object({
  expiry: z.string(),
  mac: z.string(),
  protocol: z.string(),
  ipaddr: z.string(),
  hostname: z.string(),
  clientid: z.string(),
});

const DhcpLeaseListSchema = z.object({
  network: z.string(),
  leases: z.array(DhcpLeaseSchema),
  count: z.number(),
  timestamp: z.string(),
});

const ActionResultSchema = z.object({
  network: z.string(),
  action: z.string(),
  message: z.string(),
  timestamp: z.string(),
});

function parseKV(stdout: string): Record<string, string> {
  const info: Record<string, string> = {};
  for (const line of stdout.trim().split("\n")) {
    const sep = line.indexOf(":");
    if (sep === -1) continue;
    info[line.slice(0, sep).trim()] = line.slice(sep + 1).trim();
  }
  return info;
}

function parseNetList(stdout: string) {
  const networks: Array<
    { name: string; state: string; autostart: string; persistent: string }
  > = [];
  for (const line of stdout.trim().split("\n")) {
    if (line.match(/^[-\s]*$/) || line.match(/^\s*Name/)) continue;
    const parts = line.trim().split(/\s{2,}/);
    if (parts.length >= 3) {
      networks.push({
        name: parts[0],
        state: parts[1],
        autostart: parts[2],
        persistent: parts[3] || "",
      });
    }
  }
  return networks;
}

/**
 * Swamp model for managing libvirt virtual networks via virsh.
 *
 * Supports listing and inspecting networks, defining/undefining network configs
 * from XML, starting/stopping networks, toggling autostart, and retrieving
 * active DHCP leases (IP, MAC, hostname).
 * The `uri` global argument selects the libvirt connection (default: qemu:///system).
 */
export const model = {
  type: "@evrardjp/local-libvirt/network",
  version: "2026.05.19.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    network: {
      description: "Virtual network list or detail",
      schema: NetworkListSchema.or(NetworkDetailSchema),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    dhcpLeases: {
      description: "DHCP leases for a network",
      schema: DhcpLeaseListSchema,
      lifetime: "1h",
      garbageCollection: 5,
    },
    actionResult: {
      description: "Result of a network action",
      schema: ActionResultSchema,
      lifetime: "1h",
      garbageCollection: 5,
    },
  },
  methods: {
    list: {
      description: "List all virtual networks",
      arguments: z.object({}),
      execute: async (_args: Record<never, never>, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["net-list", "--all"]);
        const rawNets = parseNetList(result.stdout);
        const networks = [];
        for (const net of rawNets) {
          const info = parseKV(
            (await virsh(uri, ["net-info", net.name])).stdout,
          );
          networks.push({
            name: net.name,
            uuid: info["UUID"] || "",
            state: info["Active"] === "yes" ? "active" : "inactive",
            autostart: info["Autostart"] || net.autostart,
            persistent: info["Persistent"] || net.persistent,
            bridge: info["Bridge"] || "",
          });
        }
        context.logger.info(`Found ${networks.length} networks`);
        for (const n of networks) {
          context.logger.info(`  ${n.name}: ${n.state}, bridge=${n.bridge}`);
        }
        const handle = await context.writeResource("network", "list", {
          uri,
          networks,
          count: networks.length,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    get: {
      description:
        "Get detailed info for a virtual network including XML config",
      arguments: z.object({ name: z.string().describe("Network name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const [infoResult, xmlResult] = await Promise.all([
          virsh(uri, ["net-info", args.name]),
          virsh(uri, ["net-dumpxml", args.name]),
        ]);
        const info = parseKV(infoResult.stdout);
        const data = {
          name: args.name,
          uuid: info["UUID"] || "",
          state: info["Active"] === "yes" ? "active" : "inactive",
          autostart: info["Autostart"] || "",
          persistent: info["Persistent"] || "",
          bridge: info["Bridge"] || "",
          xml: xmlResult.stdout,
          timestamp: new Date().toISOString(),
        };
        context.logger.info(
          `${data.name}: ${data.state}, bridge=${data.bridge}`,
        );
        const handle = await context.writeResource("network", args.name, data);
        return { dataHandles: [handle] };
      },
    },

    dumpxml: {
      description: "Get raw XML definition of a network",
      arguments: z.object({ name: z.string().describe("Network name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["net-dumpxml", args.name]);
        context.logger.info(result.stdout);
        const handle = await context.writeResource("actionResult", args.name, {
          network: args.name,
          action: "dumpxml",
          message: result.stdout,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    start: {
      description:
        "Start (activate) a virtual network; no-op if already active",
      arguments: z.object({ name: z.string().describe("Network name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const r = await virshRaw(uri, ["net-start", args.name]);
        if (r.code !== 0 && !r.stderr.includes("already active")) {
          throw new Error(
            `virsh net-start failed (exit ${r.code}): ${r.stderr.slice(-500)}`,
          );
        }
        const msg = r.stdout.trim() || `Network ${args.name} already active`;
        context.logger.info(msg);
        const handle = await context.writeResource("actionResult", args.name, {
          network: args.name,
          action: "start",
          message: msg,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    stop: {
      description: "Stop (deactivate) a virtual network",
      arguments: z.object({ name: z.string().describe("Network name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["net-destroy", args.name]);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          network: args.name,
          action: "stop",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    define: {
      description: "Define a virtual network from XML (does not start it)",
      arguments: z.object({
        xml: z.string().describe("Full libvirt network XML definition"),
      }),
      execute: async (args: { xml: string }, context: any) => {
        const { uri } = context.globalArgs;
        // @ts-ignore: Deno global available at bundle runtime
        const tmp = await Deno.makeTempFile({ suffix: ".xml" });
        try {
          // @ts-ignore: Deno global available at bundle runtime
          await Deno.writeTextFile(tmp, args.xml);
          const result = await virsh(uri, ["net-define", tmp]);
          context.logger.info(result.stdout.trim());
          const nameMatch = result.stdout.match(/Network\s+(\S+)\s+defined/);
          const name = nameMatch?.[1] || "unknown";
          const handle = await context.writeResource("actionResult", name, {
            network: name,
            action: "define",
            message: result.stdout.trim(),
            timestamp: new Date().toISOString(),
          });
          return { dataHandles: [handle] };
        } finally {
          // @ts-ignore: Deno global available at bundle runtime
          await Deno.remove(tmp);
        }
      },
    },

    undefine: {
      description: "Undefine a virtual network (remove persistent config)",
      arguments: z.object({ name: z.string().describe("Network name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["net-undefine", args.name]);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          network: args.name,
          action: "undefine",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    autostart: {
      description: "Enable or disable autostart for a virtual network",
      arguments: z.object({
        name: z.string().describe("Network name"),
        enabled: z.boolean().describe("true to enable, false to disable"),
      }),
      execute: async (
        args: { name: string; enabled: boolean },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = args.enabled
          ? ["net-autostart", args.name]
          : ["net-autostart", "--disable", args.name];
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          network: args.name,
          action: "autostart",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    dhcpLeases: {
      description: "List DHCP leases for a virtual network",
      arguments: z.object({ name: z.string().describe("Network name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const r = await virshRaw(uri, ["net-dhcp-leases", args.name]);
        const leases = [];
        for (const line of r.stdout.trim().split("\n")) {
          if (line.match(/^[-\s]*$/) || line.match(/^\s*Expiry/)) continue;
          const parts = line.trim().split(/\s{2,}/);
          if (parts.length >= 5) {
            leases.push({
              expiry: parts[0],
              mac: parts[1],
              protocol: parts[2],
              ipaddr: parts[3],
              hostname: parts[4] || "",
              clientid: parts[5] || "",
            });
          }
        }
        context.logger.info(`${leases.length} DHCP leases for ${args.name}`);
        for (const l of leases) {
          context.logger.info(`  ${l.ipaddr} → ${l.mac} (${l.hostname})`);
        }
        const handle = await context.writeResource("dhcpLeases", args.name, {
          network: args.name,
          leases,
          count: leases.length,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
