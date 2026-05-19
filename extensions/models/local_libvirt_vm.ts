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

const VmSchema = z.object({
  name: z.string(),
  state: z.string(),
  autostart: z.string(),
  vcpus: z.number(),
  memoryMB: z.number(),
  uuid: z.string(),
});

const VmListSchema = z.object({
  uri: z.string(),
  vms: z.array(VmSchema),
  count: z.number(),
  timestamp: z.string(),
});

const VmDetailSchema = z.object({
  name: z.string(),
  uuid: z.string(),
  state: z.string(),
  vcpus: z.number(),
  cpuTime: z.string(),
  memoryMB: z.number(),
  maxMemoryMB: z.number(),
  autostart: z.string(),
  disks: z.array(
    z.object({ source: z.string(), target: z.string(), bus: z.string() }),
  ),
  interfaces: z.array(
    z.object({ mac: z.string(), source: z.string(), model: z.string() }),
  ),
  graphics: z.array(
    z.object({ type: z.string(), port: z.string(), listen: z.string() }),
  ),
  timestamp: z.string(),
});

const SnapshotSchema = z.object({
  name: z.string(),
  creationTime: z.string(),
  state: z.string(),
  parent: z.string(),
  description: z.string(),
});

const SnapshotListSchema = z.object({
  domain: z.string(),
  snapshots: z.array(SnapshotSchema),
  count: z.number(),
  timestamp: z.string(),
});

const StatsSchema = z.object({
  domain: z.string(),
  stats: z.record(z.string(), z.string()),
  timestamp: z.string(),
});

const ActionResultSchema = z.object({
  domain: z.string(),
  action: z.string(),
  message: z.string(),
  state: z.string(),
  timestamp: z.string(),
});

const STATES = [
  "running",
  "idle",
  "paused",
  "in shutdown",
  "shut off",
  "crashed",
  "pmsuspended",
];

function parseVmList(stdout: string) {
  const vms: Array<{ name: string; state: string }> = [];
  for (const line of stdout.trim().split("\n")) {
    const idMatch = line.match(/^\s*(\d+|-)\s+/);
    if (!idMatch) continue;
    const rest = line.slice(idMatch[0].length);
    let name = "", state = "";
    for (const s of STATES) {
      if (rest.trimEnd().endsWith(s)) {
        name = rest.slice(0, rest.trimEnd().length - s.length).trim();
        state = s;
        break;
      }
    }
    if (!name || name === "Name") continue;
    vms.push({ name, state });
  }
  return vms;
}

function parseKV(stdout: string): Record<string, string> {
  const info: Record<string, string> = {};
  for (const line of stdout.trim().split("\n")) {
    const sep = line.indexOf(":");
    if (sep === -1) continue;
    info[line.slice(0, sep).trim()] = line.slice(sep + 1).trim();
  }
  return info;
}

function parseXmlDisks(xml: string) {
  const disks: Array<{ source: string; target: string; bus: string }> = [];
  for (const block of xml.matchAll(/<disk[^>]*>([\s\S]*?)<\/disk>/g)) {
    const src = block[1].match(/<source\s[^>]*(?:file|dev)=['"]([^'"]+)['"]/);
    const tgt = block[1].match(/<target\s[^>]*dev=['"]([^'"]+)['"]/);
    const bus = block[1].match(/<target\s[^>]*bus=['"]([^'"]+)['"]/);
    disks.push({
      source: src?.[1] || "",
      target: tgt?.[1] || "",
      bus: bus?.[1] || "",
    });
  }
  return disks;
}

function parseXmlInterfaces(xml: string) {
  const interfaces: Array<{ mac: string; source: string; model: string }> = [];
  for (
    const block of xml.matchAll(/<interface[^>]*>([\s\S]*?)<\/interface>/g)
  ) {
    const mac = block[1].match(/<mac\s[^>]*address=['"]([^'"]+)['"]/);
    const src = block[1].match(
      /<source\s[^>]*(?:bridge|network)=['"]([^'"]+)['"]/,
    );
    const mdl = block[1].match(/<model\s[^>]*type=['"]([^'"]+)['"]/);
    interfaces.push({
      mac: mac?.[1] || "",
      source: src?.[1] || "",
      model: mdl?.[1] || "",
    });
  }
  return interfaces;
}

function parseXmlGraphics(xml: string) {
  const graphics: Array<{ type: string; port: string; listen: string }> = [];
  for (
    const block of xml.matchAll(
      /<graphics\s([^>]*)\/?>(?:[\s\S]*?<\/graphics>)?/g,
    )
  ) {
    const a = block[1];
    graphics.push({
      type: a.match(/type=['"]([^'"]+)['"]/)?.[1] || "",
      port: a.match(/port=['"]([^'"]+)['"]/)?.[1] || "",
      listen: a.match(/listen=['"]([^'"]+)['"]/)?.[1] || "",
    });
  }
  return graphics;
}

function parseTableOutput(stdout: string) {
  const lines = stdout.trim().split("\n").filter((l) =>
    l.trim() && !l.match(/^[-\s]+$/)
  );
  if (lines.length < 2) return [];
  const headers = lines[0].trim().split(/\s{2,}/).map((h) => h.trim());
  return lines.slice(1).map((line) => {
    const vals = line.trim().split(/\s{2,}/);
    const row: Record<string, string> = {};
    headers.forEach((h, i) => row[h] = vals[i]?.trim() || "");
    return row;
  });
}

async function getDomState(uri: string, name: string): Promise<string> {
  const r = await virshRaw(uri, ["domstate", name]);
  return r.code === 0 ? r.stdout.trim() : "unknown";
}

async function actionAndReport(
  uri: string,
  name: string,
  action: string,
  context: any,
): Promise<{ dataHandles: any[] }> {
  const state = await getDomState(uri, name);
  context.logger.info(`${action} ${name}: state=${state}`);
  const handle = await context.writeResource("actionResult", name, {
    domain: name,
    action,
    message: `${action} completed`,
    state,
    timestamp: new Date().toISOString(),
  });
  return { dataHandles: [handle] };
}

/**
 * Swamp model for managing libvirt VMs via virsh.
 *
 * Covers full domain lifecycle (define/undefine/start/stop/save/restore),
 * resource tuning (vCPU/memory), device hotplug (disk/NIC), snapshots,
 * monitoring stats (block/net/cpu/mem), and guest-agent integration.
 * The `uri` global argument selects the libvirt connection (default: qemu:///system).
 */
export const model = {
  type: "@evrardjp/local-libvirt/vm",
  version: "2026.05.19.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    vm: {
      description: "VM list or detail",
      schema: VmListSchema.or(VmDetailSchema),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    actionResult: {
      description: "Result of a VM action",
      schema: ActionResultSchema,
      lifetime: "1h",
      garbageCollection: 5,
    },
    snapshot: {
      description: "Snapshot list or detail",
      schema: SnapshotListSchema.or(SnapshotSchema),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    stats: {
      description: "VM statistics (block, interface, memory, CPU)",
      schema: StatsSchema,
      lifetime: "1h",
      garbageCollection: 5,
    },
  },
  methods: {
    // ==================== Domain Listing ====================

    list: {
      description: "List all VMs with state, vCPUs, memory, and autostart",
      arguments: z.object({}),
      execute: async (_args: Record<never, never>, context: any) => {
        const { uri } = context.globalArgs;
        const listResult = await virsh(uri, ["list", "--all"]);
        const rawVms = parseVmList(listResult.stdout);
        const vms = [];
        for (const vm of rawVms) {
          const info = parseKV(
            (await virsh(uri, ["dominfo", vm.name])).stdout,
          );
          vms.push({
            name: vm.name,
            state: vm.state,
            autostart: info["Autostart"] || "disabled",
            vcpus: parseInt(info["CPU(s)"] || "0"),
            memoryMB: Math.round(parseInt(info["Max memory"] || "0") / 1024),
            uuid: info["UUID"] || "",
          });
        }
        context.logger.info(`Found ${vms.length} VMs`);
        for (const vm of vms) {
          context.logger.info(
            `  ${vm.name}: ${vm.state} (${vm.vcpus} vCPU, ${vm.memoryMB}MB)`,
          );
        }
        const handle = await context.writeResource("vm", "list", {
          uri,
          vms,
          count: vms.length,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    get: {
      description: "Get detailed VM info including disks, NICs, and graphics",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const [infoResult, xmlResult] = await Promise.all([
          virsh(uri, ["dominfo", args.name]),
          virsh(uri, ["dumpxml", args.name]),
        ]);
        const info = parseKV(infoResult.stdout);
        const xml = xmlResult.stdout;
        const data = {
          name: args.name,
          uuid: info["UUID"] || "",
          state: info["State"] || "",
          vcpus: parseInt(info["CPU(s)"] || "0"),
          cpuTime: info["CPU time"] || "",
          memoryMB: Math.round(parseInt(info["Used memory"] || "0") / 1024),
          maxMemoryMB: Math.round(parseInt(info["Max memory"] || "0") / 1024),
          autostart: info["Autostart"] || "",
          disks: parseXmlDisks(xml),
          interfaces: parseXmlInterfaces(xml),
          graphics: parseXmlGraphics(xml),
          timestamp: new Date().toISOString(),
        };
        context.logger.info(
          `${data.name}: ${data.state}, ${data.vcpus} vCPU, ${data.memoryMB}/${data.maxMemoryMB}MB`,
        );
        const handle = await context.writeResource("vm", args.name, data);
        return { dataHandles: [handle] };
      },
    },

    dumpxml: {
      description: "Get raw XML definition of a VM",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["dumpxml", args.name]);
        context.logger.info(result.stdout);
        const handle = await context.writeResource("actionResult", args.name, {
          domain: args.name,
          action: "dumpxml",
          message: result.stdout,
          state: "",
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    // ==================== Domain Lifecycle ====================

    define: {
      description:
        "Define a VM from XML (create or update persistent config); idempotent — reuses existing UUID",
      arguments: z.object({
        xml: z.string().describe("Libvirt domain XML"),
      }),
      execute: async (args: { xml: string }, context: any) => {
        const { uri } = context.globalArgs;
        const nameMatch = args.xml.match(/<name>([^<]+)<\/name>/);
        const domainName = nameMatch?.[1];

        let xml = args.xml;
        if (domainName && !args.xml.includes("<uuid>")) {
          const uuidResult = await virshRaw(uri, ["domuuid", domainName]);
          if (uuidResult.code === 0) {
            const existingUuid = uuidResult.stdout.trim();
            xml = xml.replace(
              `<name>${domainName}</name>`,
              `<name>${domainName}</name>\n  <uuid>${existingUuid}</uuid>`,
            );
          }
        }

        // @ts-ignore: Deno global available at bundle runtime
        const tmp = await Deno.makeTempFile({ suffix: ".xml" });
        try {
          // @ts-ignore: Deno global available at bundle runtime
          await Deno.writeTextFile(tmp, xml);
          const r = await virsh(uri, ["define", tmp]);
          const defNameMatch = r.stdout.match(
            /Domain\s+'?([^'\s]+)'?\s+defined/,
          );
          const name = defNameMatch?.[1] || domainName || "unknown";
          context.logger.info(r.stdout.trim());
          const handle = await context.writeResource("actionResult", name, {
            domain: name,
            action: "define",
            message: r.stdout.trim(),
            state: "shut off",
            timestamp: new Date().toISOString(),
          });
          return { dataHandles: [handle] };
        } finally {
          // @ts-ignore: Deno global available at bundle runtime
          await Deno.remove(tmp);
        }
      },
    },

    start: {
      description: "Start a VM by name; no-op if already running",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const r = await virshRaw(uri, ["start", args.name]);
        if (r.code !== 0 && !r.stderr.includes("already active")) {
          throw new Error(
            `virsh start failed (exit ${r.code}): ${r.stderr.slice(-500)}`,
          );
        }
        const msg = r.stdout.trim() || `Domain ${args.name} already running`;
        context.logger.info(msg);
        return actionAndReport(uri, args.name, "start", context);
      },
    },

    stop: {
      description: "Gracefully shut down a VM (ACPI shutdown signal)",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        await virsh(uri, ["shutdown", args.name]);
        return actionAndReport(uri, args.name, "shutdown", context);
      },
    },

    forceStop: {
      description: "Force stop a VM (like pulling the power cord)",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        await virsh(uri, ["destroy", args.name]);
        return actionAndReport(uri, args.name, "destroy", context);
      },
    },

    restart: {
      description: "Reboot a running VM",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        await virsh(uri, ["reboot", args.name]);
        return actionAndReport(uri, args.name, "reboot", context);
      },
    },

    reset: {
      description: "Hard reset a VM (no ACPI, immediate reset)",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        await virsh(uri, ["reset", args.name]);
        return actionAndReport(uri, args.name, "reset", context);
      },
    },

    suspend: {
      description: "Suspend (pause) a running VM",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        await virsh(uri, ["suspend", args.name]);
        return actionAndReport(uri, args.name, "suspend", context);
      },
    },

    resume: {
      description: "Resume a suspended (paused) VM",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        await virsh(uri, ["resume", args.name]);
        return actionAndReport(uri, args.name, "resume", context);
      },
    },

    autostart: {
      description: "Enable or disable autostart for a VM",
      arguments: z.object({
        name: z.string().describe("VM name"),
        enabled: z.boolean().describe("true to enable, false to disable"),
      }),
      execute: async (
        args: { name: string; enabled: boolean },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = args.enabled
          ? ["autostart", args.name]
          : ["autostart", "--disable", args.name];
        await virsh(uri, cmdArgs);
        return actionAndReport(uri, args.name, "autostart", context);
      },
    },

    undefine: {
      description: "Undefine a VM (remove its persistent configuration)",
      arguments: z.object({
        name: z.string().describe("VM name"),
        removeStorage: z.boolean().default(false).describe(
          "Also remove all associated storage volumes",
        ),
        snapshotsMetadata: z.boolean().default(false).describe(
          "Also remove snapshot metadata",
        ),
      }),
      execute: async (
        args: {
          name: string;
          removeStorage: boolean;
          snapshotsMetadata: boolean;
        },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = ["undefine", args.name];
        if (args.removeStorage) cmdArgs.push("--remove-all-storage");
        if (args.snapshotsMetadata) cmdArgs.push("--snapshots-metadata");
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          domain: args.name,
          action: "undefine",
          message: result.stdout.trim(),
          state: "undefined",
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    rename: {
      description: "Rename a VM (must be shut off)",
      arguments: z.object({
        name: z.string().describe("Current VM name"),
        newName: z.string().describe("New VM name"),
      }),
      execute: async (
        args: { name: string; newName: string },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["domrename", args.name, args.newName]);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource(
          "actionResult",
          args.newName,
          {
            domain: args.newName,
            action: "rename",
            message: `Renamed ${args.name} → ${args.newName}`,
            state: "shut off",
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    save: {
      description: "Save VM state to a file (like hibernate)",
      arguments: z.object({
        name: z.string().describe("VM name"),
        file: z.string().describe(
          "Absolute path on this host to save state to",
        ),
      }),
      execute: async (args: { name: string; file: string }, context: any) => {
        const { uri } = context.globalArgs;
        await virsh(uri, ["save", args.name, args.file]);
        context.logger.info(`Saved VM ${args.name} to ${args.file}`);
        const handle = await context.writeResource("actionResult", args.name, {
          domain: args.name,
          action: "save",
          message: `State saved to ${args.file}`,
          state: "saved",
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    restore: {
      description: "Restore a VM from a saved state file",
      arguments: z.object({
        file: z.string().describe("Absolute path on this host to restore from"),
      }),
      execute: async (args: { file: string }, context: any) => {
        const { uri } = context.globalArgs;
        await virsh(uri, ["restore", args.file]);
        context.logger.info(`Restored from ${args.file}`);
        const handle = await context.writeResource(
          "actionResult",
          "restored",
          {
            domain: "restored",
            action: "restore",
            message: `Restored from ${args.file}`,
            state: "running",
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    // ==================== Resource Tuning ====================

    setVcpus: {
      description: "Change the number of virtual CPUs",
      arguments: z.object({
        name: z.string().describe("VM name"),
        count: z.number().int().min(1).describe("Number of vCPUs"),
        config: z.boolean().default(false).describe(
          "Apply to persistent config (next boot)",
        ),
        live: z.boolean().default(true).describe(
          "Apply to running VM (hotplug)",
        ),
      }),
      execute: async (
        args: {
          name: string;
          count: number;
          config: boolean;
          live: boolean;
        },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = ["setvcpus", args.name, String(args.count)];
        if (args.live) cmdArgs.push("--live");
        if (args.config) cmdArgs.push("--config");
        if (!args.live && !args.config) cmdArgs.push("--config");
        await virsh(uri, cmdArgs);
        context.logger.info(`Set vCPUs for ${args.name} to ${args.count}`);
        return actionAndReport(uri, args.name, "setVcpus", context);
      },
    },

    setMemory: {
      description: "Change memory allocation (in MiB)",
      arguments: z.object({
        name: z.string().describe("VM name"),
        sizeMB: z.number().int().min(64).describe("Memory in MiB"),
        maximum: z.boolean().default(false).describe(
          "Set maximum memory instead of current",
        ),
        config: z.boolean().default(false).describe(
          "Apply to persistent config",
        ),
        live: z.boolean().default(true).describe("Apply to running VM"),
      }),
      execute: async (
        args: {
          name: string;
          sizeMB: number;
          maximum: boolean;
          config: boolean;
          live: boolean;
        },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmd = args.maximum ? "setmaxmem" : "setmem";
        const sizeKB = String(args.sizeMB * 1024);
        const cmdArgs = [cmd, args.name, sizeKB];
        if (args.live && !args.maximum) cmdArgs.push("--live");
        if (args.config) cmdArgs.push("--config");
        if (!args.live && !args.config) cmdArgs.push("--config");
        await virsh(uri, cmdArgs);
        context.logger.info(
          `Set ${cmd} for ${args.name} to ${args.sizeMB}MB`,
        );
        return actionAndReport(uri, args.name, cmd, context);
      },
    },

    attachDisk: {
      description: "Attach a disk device to a VM",
      arguments: z.object({
        name: z.string().describe("VM name"),
        source: z.string().describe(
          "Disk source path (image file or block device)",
        ),
        target: z.string().describe("Target device name (e.g. vdb, sdb)"),
        driver: z.enum(["qcow2", "raw"]).default("qcow2").describe(
          "Disk driver/format",
        ),
        cache: z.enum([
          "none",
          "writethrough",
          "writeback",
          "directsync",
          "unsafe",
        ]).optional().describe("Cache mode"),
        persistent: z.boolean().default(false).describe(
          "Make change persistent across reboots",
        ),
      }),
      execute: async (
        args: {
          name: string;
          source: string;
          target: string;
          driver: string;
          cache?: string;
          persistent: boolean;
        },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = [
          "attach-disk",
          args.name,
          args.source,
          args.target,
          "--driver",
          "qemu",
          "--subdriver",
          args.driver,
        ];
        if (args.cache) cmdArgs.push("--cache", args.cache);
        if (args.persistent) cmdArgs.push("--persistent");
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        return actionAndReport(uri, args.name, "attachDisk", context);
      },
    },

    detachDisk: {
      description: "Detach a disk device from a VM",
      arguments: z.object({
        name: z.string().describe("VM name"),
        target: z.string().describe("Target device name to detach (e.g. vdb)"),
        persistent: z.boolean().default(false).describe(
          "Make change persistent",
        ),
      }),
      execute: async (
        args: { name: string; target: string; persistent: boolean },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = ["detach-disk", args.name, args.target];
        if (args.persistent) cmdArgs.push("--persistent");
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        return actionAndReport(uri, args.name, "detachDisk", context);
      },
    },

    attachInterface: {
      description: "Attach a network interface to a VM",
      arguments: z.object({
        name: z.string().describe("VM name"),
        type: z.enum(["bridge", "network"]).describe("Interface type"),
        source: z.string().describe(
          "Source bridge/network name (e.g. br0, default)",
        ),
        model: z.string().default("virtio").describe(
          "NIC model (virtio, e1000, rtl8139)",
        ),
        persistent: z.boolean().default(false).describe(
          "Make change persistent",
        ),
      }),
      execute: async (
        args: {
          name: string;
          type: string;
          source: string;
          model: string;
          persistent: boolean;
        },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = [
          "attach-interface",
          args.name,
          args.type,
          args.source,
          "--model",
          args.model,
        ];
        if (args.persistent) cmdArgs.push("--persistent");
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        return actionAndReport(uri, args.name, "attachInterface", context);
      },
    },

    detachInterface: {
      description: "Detach a network interface from a VM by MAC address",
      arguments: z.object({
        name: z.string().describe("VM name"),
        type: z.enum(["bridge", "network"]).describe("Interface type"),
        mac: z.string().describe("MAC address of the interface to detach"),
        persistent: z.boolean().default(false).describe(
          "Make change persistent",
        ),
      }),
      execute: async (
        args: {
          name: string;
          type: string;
          mac: string;
          persistent: boolean;
        },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = [
          "detach-interface",
          args.name,
          args.type,
          "--mac",
          args.mac,
        ];
        if (args.persistent) cmdArgs.push("--persistent");
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        return actionAndReport(uri, args.name, "detachInterface", context);
      },
    },

    changeMedia: {
      description: "Change CD/DVD media for a VM",
      arguments: z.object({
        name: z.string().describe("VM name"),
        target: z.string().describe("Target device (e.g. hda, sda)"),
        source: z.string().optional().describe("New ISO path (omit to eject)"),
      }),
      execute: async (
        args: { name: string; target: string; source?: string },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = ["change-media", args.name, args.target];
        if (args.source) {
          cmdArgs.push(args.source, "--insert");
        } else {
          cmdArgs.push("--eject");
        }
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        return actionAndReport(uri, args.name, "changeMedia", context);
      },
    },

    // ==================== Monitoring ====================

    blockList: {
      description: "List all block devices for a VM",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, [
          "domblklist",
          args.name,
          "--details",
        ]);
        context.logger.info(result.stdout);
        const handle = await context.writeResource(
          "stats",
          `${args.name}-blklist`,
          {
            domain: args.name,
            stats: { output: result.stdout },
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    interfaceList: {
      description: "List all network interfaces for a VM",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["domiflist", args.name]);
        context.logger.info(result.stdout);
        const handle = await context.writeResource(
          "stats",
          `${args.name}-iflist`,
          {
            domain: args.name,
            stats: { output: result.stdout },
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    interfaceAddresses: {
      description: "Get IP addresses of a VM's interfaces",
      arguments: z.object({
        name: z.string().describe("VM name"),
        source: z.enum(["lease", "agent", "arp"]).default("lease").describe(
          "Address source: lease (DHCP), agent (guest-agent), arp",
        ),
      }),
      execute: async (
        args: { name: string; source: string },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const r = await virshRaw(uri, [
          "domifaddr",
          args.name,
          "--source",
          args.source,
        ]);
        context.logger.info(r.stdout || "(no addresses found)");
        const handle = await context.writeResource(
          "stats",
          `${args.name}-ifaddr`,
          {
            domain: args.name,
            stats: { source: args.source, output: r.stdout },
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    blockStats: {
      description: "Get block device I/O statistics for a VM",
      arguments: z.object({
        name: z.string().describe("VM name"),
        device: z.string().optional().describe(
          "Specific block device (e.g. vda). Omit for all.",
        ),
      }),
      execute: async (
        args: { name: string; device?: string },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = ["domblkstat", args.name];
        if (args.device) cmdArgs.push(args.device);
        const result = await virsh(uri, cmdArgs);
        const stats = parseKV(result.stdout);
        context.logger.info(result.stdout);
        const handle = await context.writeResource(
          "stats",
          `${args.name}-blkstat`,
          {
            domain: args.name,
            stats,
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    interfaceStats: {
      description: "Get network interface statistics for a VM",
      arguments: z.object({
        name: z.string().describe("VM name"),
        interface: z.string().describe("Interface device name (e.g. vnet0)"),
      }),
      execute: async (
        args: { name: string; interface: string },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, [
          "domifstat",
          args.name,
          args.interface,
        ]);
        const stats = parseKV(result.stdout);
        context.logger.info(result.stdout);
        const handle = await context.writeResource(
          "stats",
          `${args.name}-ifstat`,
          {
            domain: args.name,
            stats,
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    memoryStats: {
      description: "Get memory statistics for a VM",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["dommemstat", args.name]);
        const stats: Record<string, string> = {};
        for (const line of result.stdout.trim().split("\n")) {
          const parts = line.trim().split(/\s+/);
          if (parts.length >= 2) stats[parts[0]] = parts.slice(1).join(" ");
        }
        context.logger.info(result.stdout);
        const handle = await context.writeResource(
          "stats",
          `${args.name}-memstat`,
          {
            domain: args.name,
            stats,
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    cpuStats: {
      description: "Get CPU statistics for a VM",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["cpu-stats", args.name, "--total"]);
        const stats = parseKV(result.stdout);
        context.logger.info(result.stdout);
        const handle = await context.writeResource(
          "stats",
          `${args.name}-cpustat`,
          {
            domain: args.name,
            stats,
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    domstats: {
      description:
        "Get comprehensive statistics for a VM (state, CPU, balloon, vCPU, net, block)",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["domstats", args.name]);
        const stats: Record<string, string> = {};
        for (const line of result.stdout.trim().split("\n")) {
          const eq = line.indexOf("=");
          if (eq === -1) continue;
          stats[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
        }
        context.logger.info(
          `${Object.keys(stats).length} stats collected for ${args.name}`,
        );
        const handle = await context.writeResource(
          "stats",
          `${args.name}-domstats`,
          {
            domain: args.name,
            stats,
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    // ==================== Snapshots ====================

    snapshotList: {
      description: "List all snapshots for a VM",
      arguments: z.object({ name: z.string().describe("VM name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const [treeResult, listResult] = await Promise.all([
          virshRaw(uri, ["snapshot-list", args.name, "--tree"]),
          virshRaw(uri, ["snapshot-list", args.name]),
        ]);
        const snapshots = [];
        const rows = parseTableOutput(listResult.stdout);
        for (const row of rows) {
          const name = row["Name"] || "";
          if (!name) continue;
          const infoResult = await virshRaw(uri, [
            "snapshot-info",
            args.name,
            name,
          ]);
          const info = parseKV(infoResult.stdout);
          snapshots.push({
            name,
            creationTime: row["Creation Time"] || info["Date"] || "",
            state: row["State"] || info["State"] || "",
            parent: info["Parent"] || "",
            description: info["Description"] || "",
          });
        }
        context.logger.info(
          `${snapshots.length} snapshots for ${args.name}`,
        );
        if (treeResult.stdout.trim()) context.logger.info(treeResult.stdout);
        const handle = await context.writeResource(
          "snapshot",
          `${args.name}-list`,
          {
            domain: args.name,
            snapshots,
            count: snapshots.length,
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    snapshotCreate: {
      description: "Create a snapshot of a VM",
      arguments: z.object({
        name: z.string().describe("VM name"),
        snapshotName: z.string().describe("Name for the snapshot"),
        description: z.string().optional().describe("Snapshot description"),
        quiesce: z.boolean().default(false).describe(
          "Quiesce guest filesystem (requires guest agent)",
        ),
        diskOnly: z.boolean().default(false).describe(
          "Disk-only snapshot (no memory)",
        ),
      }),
      execute: async (
        args: {
          name: string;
          snapshotName: string;
          description?: string;
          quiesce: boolean;
          diskOnly: boolean;
        },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = [
          "snapshot-create-as",
          args.name,
          "--name",
          args.snapshotName,
        ];
        if (args.description) {
          cmdArgs.push("--description", args.description);
        }
        if (args.quiesce) cmdArgs.push("--quiesce");
        if (args.diskOnly) cmdArgs.push("--disk-only");
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource(
          "snapshot",
          `${args.name}-${args.snapshotName}`,
          {
            name: args.snapshotName,
            creationTime: new Date().toISOString(),
            state: "created",
            parent: "",
            description: args.description || "",
          },
        );
        return { dataHandles: [handle] };
      },
    },

    snapshotInfo: {
      description: "Get info about a specific snapshot",
      arguments: z.object({
        name: z.string().describe("VM name"),
        snapshotName: z.string().describe("Snapshot name"),
      }),
      execute: async (
        args: { name: string; snapshotName: string },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, [
          "snapshot-info",
          args.name,
          args.snapshotName,
        ]);
        const info = parseKV(result.stdout);
        context.logger.info(result.stdout);
        const handle = await context.writeResource(
          "snapshot",
          `${args.name}-${args.snapshotName}`,
          {
            name: args.snapshotName,
            creationTime: info["Date"] || "",
            state: info["State"] || "",
            parent: info["Parent"] || "",
            description: info["Description"] || "",
          },
        );
        return { dataHandles: [handle] };
      },
    },

    snapshotRevert: {
      description: "Revert a VM to a snapshot",
      arguments: z.object({
        name: z.string().describe("VM name"),
        snapshotName: z.string().describe("Snapshot name to revert to"),
        running: z.boolean().default(false).describe("Start VM after revert"),
        paused: z.boolean().default(false).describe(
          "Leave VM paused after revert",
        ),
      }),
      execute: async (
        args: {
          name: string;
          snapshotName: string;
          running: boolean;
          paused: boolean;
        },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = ["snapshot-revert", args.name, args.snapshotName];
        if (args.running) cmdArgs.push("--running");
        if (args.paused) cmdArgs.push("--paused");
        await virsh(uri, cmdArgs);
        context.logger.info(
          `Reverted ${args.name} to snapshot ${args.snapshotName}`,
        );
        return actionAndReport(uri, args.name, "snapshotRevert", context);
      },
    },

    snapshotDelete: {
      description: "Delete a snapshot",
      arguments: z.object({
        name: z.string().describe("VM name"),
        snapshotName: z.string().describe("Snapshot name to delete"),
        children: z.boolean().default(false).describe(
          "Also delete child snapshots",
        ),
      }),
      execute: async (
        args: { name: string; snapshotName: string; children: boolean },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = ["snapshot-delete", args.name, args.snapshotName];
        if (args.children) cmdArgs.push("--children");
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource(
          "actionResult",
          `${args.name}-snapdel`,
          {
            domain: args.name,
            action: "snapshotDelete",
            message: `Deleted snapshot ${args.snapshotName}`,
            state: "",
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    snapshotDumpxml: {
      description: "Get raw XML of a snapshot",
      arguments: z.object({
        name: z.string().describe("VM name"),
        snapshotName: z.string().describe("Snapshot name"),
      }),
      execute: async (
        args: { name: string; snapshotName: string },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, [
          "snapshot-dumpxml",
          args.name,
          args.snapshotName,
        ]);
        context.logger.info(result.stdout);
        const handle = await context.writeResource(
          "actionResult",
          `${args.name}-snapxml`,
          {
            domain: args.name,
            action: "snapshotDumpxml",
            message: result.stdout,
            state: "",
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    // ==================== Guest Agent ====================

    guestInfo: {
      description:
        "Query guest information via QEMU guest agent (hostname, OS, IPs, filesystems, etc.)",
      arguments: z.object({
        name: z.string().describe("VM name"),
        types: z.string().optional().describe(
          "Comma-separated types: users, os, timezone, hostname, filesystem, disk, interface (omit for all)",
        ),
      }),
      execute: async (
        args: { name: string; types?: string },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = ["guestinfo", args.name];
        if (args.types) {
          for (const t of args.types.split(",").map((t) => t.trim())) {
            cmdArgs.push(`--${t}`);
          }
        }
        const r = await virshRaw(uri, cmdArgs);
        if (r.code !== 0) {
          context.logger.warn(
            `Guest agent not available: ${r.stderr.slice(-200)}`,
          );
        }
        const stats = parseKV(r.stdout);
        context.logger.info(r.stdout || "(no guest agent response)");
        const handle = await context.writeResource(
          "stats",
          `${args.name}-guestinfo`,
          {
            domain: args.name,
            stats,
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    setUserPassword: {
      description:
        "Set a user password inside the guest (requires guest agent)",
      arguments: z.object({
        name: z.string().describe("VM name"),
        username: z.string().describe("Username inside the guest"),
        password: z.string().describe("New password"),
        encrypted: z.boolean().default(false).describe(
          "Password is already encrypted/hashed",
        ),
      }),
      execute: async (
        args: {
          name: string;
          username: string;
          password: string;
          encrypted: boolean;
        },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = [
          "set-user-password",
          args.name,
          args.username,
          args.password,
        ];
        if (args.encrypted) cmdArgs.push("--encrypted");
        await virsh(uri, cmdArgs);
        context.logger.info(
          `Set password for user ${args.username} in ${args.name}`,
        );
        const handle = await context.writeResource("actionResult", args.name, {
          domain: args.name,
          action: "setUserPassword",
          message: `Password set for ${args.username}`,
          state: "",
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
