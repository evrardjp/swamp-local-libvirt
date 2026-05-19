// deno-lint-ignore-file no-explicit-any
import { z } from "npm:zod@4";

async function virsh(
  uri: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  // @ts-ignore: Deno global available at bundle runtime
  const proc = new Deno.Command("virsh", {
    args,
    env: { ...Deno.env.toObject(), LIBVIRT_DEFAULT_URI: uri },
    stdout: "piped",
    stderr: "piped",
  });
  const result = await proc.output();
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  if (result.code !== 0) {
    throw new Error(
      `virsh ${args[0]} failed (exit ${result.code}): ${stderr.slice(-500)}`,
    );
  }
  return { stdout, stderr };
}

const GlobalArgsSchema = z.object({
  uri: z.string().default("qemu:///system").describe("Libvirt connection URI"),
});

const HostInfoSchema = z.object({
  uri: z.string(),
  hostname: z.string(),
  cpuModel: z.string(),
  cpuCount: z.number(),
  cpuFrequency: z.string(),
  cpuSockets: z.number(),
  coresPerSocket: z.number(),
  threadsPerCore: z.number(),
  numaNodes: z.number(),
  memoryMB: z.number(),
  libvirtVersion: z.string(),
  hypervisorVersion: z.string(),
  timestamp: z.string(),
});

const StatsSchema = z.object({
  type: z.string(),
  stats: z.record(z.string(), z.string()),
  timestamp: z.string(),
});

const DeviceListSchema = z.object({
  uri: z.string(),
  devices: z.array(z.object({ name: z.string(), type: z.string() })),
  count: z.number(),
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

/**
 * Swamp model for querying libvirt hypervisor host information.
 *
 * Reports CPU model, topology, memory, libvirt and hypervisor versions,
 * host capabilities XML, SMBIOS sysinfo, live CPU and memory statistics,
 * and the node device list (PCI, USB, network, storage controllers).
 * The `uri` global argument selects the libvirt connection (default: qemu:///system).
 */
export const model = {
  type: "@evrardjp/local-libvirt/host",
  version: "2026.05.19.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    info: {
      description: "Hypervisor host information",
      schema: HostInfoSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    stats: {
      description: "Host statistics (CPU, memory)",
      schema: StatsSchema,
      lifetime: "1h",
      garbageCollection: 5,
    },
    devices: {
      description: "Node device list",
      schema: DeviceListSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    info: {
      description: "Get hypervisor host info (CPU, memory, versions)",
      arguments: z.object({}),
      execute: async (_args: Record<never, never>, context: any) => {
        const { uri } = context.globalArgs;
        const [nodeResult, hostnameResult, versionResult] = await Promise.all([
          virsh(uri, ["nodeinfo"]),
          virsh(uri, ["hostname"]),
          virsh(uri, ["version"]),
        ]);
        const node = parseKV(nodeResult.stdout);
        const ver = parseKV(versionResult.stdout);
        const data = {
          uri,
          hostname: hostnameResult.stdout.trim(),
          cpuModel: node["CPU model"] || "",
          cpuCount: parseInt(node["CPU(s)"] || "0"),
          cpuFrequency: node["CPU frequency"] || "",
          cpuSockets: parseInt(node["CPU socket(s)"] || "0"),
          coresPerSocket: parseInt(node["Core(s) per socket"] || "0"),
          threadsPerCore: parseInt(node["Thread(s) per core"] || "0"),
          numaNodes: parseInt(node["NUMA cell(s)"] || "0"),
          memoryMB: Math.round(parseInt(node["Memory size"] || "0") / 1024),
          libvirtVersion: ver["Using library"] || "",
          hypervisorVersion: ver["Running hypervisor"] || "",
          timestamp: new Date().toISOString(),
        };
        context.logger.info(
          `${data.hostname}: ${data.cpuModel}, ${data.cpuCount} CPUs, ${data.memoryMB}MB RAM`,
        );
        context.logger.info(`Libvirt: ${data.libvirtVersion}`);
        context.logger.info(`Hypervisor: ${data.hypervisorVersion}`);
        const handle = await context.writeResource("info", "main", data);
        return { dataHandles: [handle] };
      },
    },

    capabilities: {
      description: "Get hypervisor capabilities XML",
      arguments: z.object({}),
      execute: async (_args: Record<never, never>, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["capabilities"]);
        context.logger.info(`Capabilities XML: ${result.stdout.length} bytes`);
        const handle = await context.writeResource("stats", "capabilities", {
          type: "capabilities",
          stats: { xml: result.stdout },
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    sysinfo: {
      description: "Get host system information (SMBIOS/DMI data)",
      arguments: z.object({}),
      execute: async (_args: Record<never, never>, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["sysinfo"]);
        context.logger.info(`Sysinfo XML: ${result.stdout.length} bytes`);
        const handle = await context.writeResource("stats", "sysinfo", {
          type: "sysinfo",
          stats: { xml: result.stdout },
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    cpuStats: {
      description: "Get host CPU usage statistics",
      arguments: z.object({}),
      execute: async (_args: Record<never, never>, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["nodecpustats", "--percent"]);
        const stats: Record<string, string> = {};
        for (const line of result.stdout.trim().split("\n")) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2) stats[parts[0]] = parts.slice(1).join(" ");
        }
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("stats", "cpustats", {
          type: "nodecpustats",
          stats,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    memStats: {
      description: "Get host memory statistics",
      arguments: z.object({}),
      execute: async (_args: Record<never, never>, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["nodememstats"]);
        const stats: Record<string, string> = {};
        for (const line of result.stdout.trim().split("\n")) {
          const sep = line.indexOf(":");
          if (sep !== -1) {
            stats[line.slice(0, sep).trim()] = line.slice(sep + 1).trim();
          }
        }
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("stats", "memstats", {
          type: "nodememstats",
          stats,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    deviceList: {
      description:
        "List node devices (PCI, USB, network, storage controllers, etc.)",
      arguments: z.object({
        cap: z.string().optional().describe(
          "Filter by capability: system, pci, usb, usb_device, net, scsi_host, scsi, storage, drm",
        ),
      }),
      execute: async (args: { cap?: string }, context: any) => {
        const { uri } = context.globalArgs;
        const listArgs = args.cap
          ? ["nodedev-list", "--cap", args.cap]
          : ["nodedev-list"];
        const [treeResult, listResult] = await Promise.all([
          virsh(uri, ["nodedev-list", "--tree"]),
          virsh(uri, listArgs),
        ]);
        const devices = listResult.stdout.trim().split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .map((name) => ({ name, type: args.cap || "all" }));
        context.logger.info(
          `${devices.length} devices${args.cap ? ` (cap=${args.cap})` : ""}`,
        );
        context.logger.info(treeResult.stdout);
        const handle = await context.writeResource("devices", "list", {
          uri,
          devices,
          count: devices.length,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
