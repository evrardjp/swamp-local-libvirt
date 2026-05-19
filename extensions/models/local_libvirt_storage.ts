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

const PoolSchema = z.object({
  name: z.string(),
  uuid: z.string(),
  state: z.string(),
  autostart: z.string(),
  persistent: z.string(),
  type: z.string(),
  capacity: z.string(),
  allocation: z.string(),
  available: z.string(),
});

const PoolListSchema = z.object({
  uri: z.string(),
  pools: z.array(PoolSchema),
  count: z.number(),
  timestamp: z.string(),
});

const PoolDetailSchema = z.object({
  name: z.string(),
  uuid: z.string(),
  state: z.string(),
  autostart: z.string(),
  persistent: z.string(),
  type: z.string(),
  capacity: z.string(),
  allocation: z.string(),
  available: z.string(),
  xml: z.string(),
  timestamp: z.string(),
});

const VolumeSchema = z.object({
  name: z.string(),
  pool: z.string(),
  type: z.string(),
  capacity: z.string(),
  allocation: z.string(),
  path: z.string(),
});

const VolumeListSchema = z.object({
  pool: z.string(),
  volumes: z.array(VolumeSchema),
  count: z.number(),
  timestamp: z.string(),
});

const VolumeDetailSchema = z.object({
  name: z.string(),
  pool: z.string(),
  type: z.string(),
  capacity: z.string(),
  allocation: z.string(),
  path: z.string(),
  xml: z.string(),
  timestamp: z.string(),
});

const ActionResultSchema = z.object({
  resource: z.string(),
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

function parsePoolList(stdout: string) {
  const pools: Array<{ name: string; state: string; autostart: string }> = [];
  for (const line of stdout.trim().split("\n")) {
    if (line.match(/^[-\s]*$/) || line.match(/^\s*Name/)) continue;
    const parts = line.trim().split(/\s{2,}/);
    if (parts.length >= 2) {
      pools.push({
        name: parts[0],
        state: parts[1],
        autostart: parts[2] || "",
      });
    }
  }
  return pools;
}

function parseVolList(stdout: string) {
  const vols: Array<{ name: string; path: string }> = [];
  for (const line of stdout.trim().split("\n")) {
    if (line.match(/^[-\s]*$/) || line.match(/^\s*Name/)) continue;
    const parts = line.trim().split(/\s{2,}/);
    if (parts.length >= 2) {
      vols.push({ name: parts[0], path: parts[1] || "" });
    }
  }
  return vols;
}

/**
 * Swamp model for managing libvirt storage pools and volumes via virsh.
 *
 * Pools: list, get, define, undefine, start, stop, autostart, refresh.
 * Volumes: list, get, create (qcow2/raw/vmdk), delete, resize, clone.
 * The `uri` global argument selects the libvirt connection (default: qemu:///system).
 */
export const model = {
  type: "@evrardjp/local-libvirt/storage",
  version: "2026.05.19.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    pool: {
      description: "Storage pool list or detail",
      schema: PoolListSchema.or(PoolDetailSchema),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    volume: {
      description: "Storage volume list or detail",
      schema: VolumeListSchema.or(VolumeDetailSchema),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    actionResult: {
      description: "Result of a storage action",
      schema: ActionResultSchema,
      lifetime: "1h",
      garbageCollection: 5,
    },
  },
  methods: {
    // ==================== Storage Pools ====================

    poolList: {
      description: "List all storage pools",
      arguments: z.object({}),
      execute: async (_args: Record<never, never>, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["pool-list", "--all", "--details"]);
        const rawPools = parsePoolList(result.stdout);
        const pools = [];
        for (const p of rawPools) {
          const info = parseKV(
            (await virsh(uri, ["pool-info", p.name])).stdout,
          );
          pools.push({
            name: p.name,
            uuid: info["UUID"] || "",
            state: info["State"] || p.state,
            autostart: info["Autostart"] || p.autostart,
            persistent: info["Persistent"] || "",
            type: info["Type"] || "",
            capacity: info["Capacity"] || "",
            allocation: info["Allocation"] || "",
            available: info["Available"] || "",
          });
        }
        context.logger.info(`Found ${pools.length} storage pools`);
        for (const p of pools) {
          context.logger.info(
            `  ${p.name}: ${p.state} (${p.type}, ${p.capacity})`,
          );
        }
        const handle = await context.writeResource("pool", "list", {
          uri,
          pools,
          count: pools.length,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    poolGet: {
      description: "Get detailed info for a storage pool including XML",
      arguments: z.object({ name: z.string().describe("Pool name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const [infoResult, xmlResult] = await Promise.all([
          virsh(uri, ["pool-info", args.name]),
          virsh(uri, ["pool-dumpxml", args.name]),
        ]);
        const info = parseKV(infoResult.stdout);
        const data = {
          name: args.name,
          uuid: info["UUID"] || "",
          state: info["State"] || "",
          autostart: info["Autostart"] || "",
          persistent: info["Persistent"] || "",
          type: info["Type"] || "",
          capacity: info["Capacity"] || "",
          allocation: info["Allocation"] || "",
          available: info["Available"] || "",
          xml: xmlResult.stdout,
          timestamp: new Date().toISOString(),
        };
        context.logger.info(
          `${data.name}: ${data.state}, ${data.type}, capacity=${data.capacity}`,
        );
        const handle = await context.writeResource("pool", args.name, data);
        return { dataHandles: [handle] };
      },
    },

    poolStart: {
      description: "Start (activate) a storage pool",
      arguments: z.object({ name: z.string().describe("Pool name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["pool-start", args.name]);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          resource: args.name,
          action: "poolStart",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    poolStop: {
      description: "Stop (deactivate) a storage pool",
      arguments: z.object({ name: z.string().describe("Pool name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["pool-destroy", args.name]);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          resource: args.name,
          action: "poolStop",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    poolDefine: {
      description: "Define a storage pool from parameters",
      arguments: z.object({
        name: z.string().describe("Pool name"),
        type: z.enum([
          "dir",
          "fs",
          "netfs",
          "disk",
          "iscsi",
          "logical",
          "scsi",
          "mpath",
          "rbd",
          "gluster",
          "zfs",
        ]).describe("Pool type"),
        target: z.string().optional().describe(
          "Target path (e.g. /var/lib/libvirt/images)",
        ),
        sourceHost: z.string().optional().describe(
          "Source host for network pools",
        ),
        sourcePath: z.string().optional().describe("Source path/name"),
        sourceFormat: z.string().optional().describe(
          "Source format (e.g. nfs, cifs, auto)",
        ),
      }),
      execute: async (
        args: {
          name: string;
          type: string;
          target?: string;
          sourceHost?: string;
          sourcePath?: string;
          sourceFormat?: string;
        },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = ["pool-define-as", args.name, args.type];
        if (args.sourceHost) cmdArgs.push("--source-host", args.sourceHost);
        if (args.sourcePath) cmdArgs.push("--source-path", args.sourcePath);
        if (args.sourceFormat) {
          cmdArgs.push("--source-format", args.sourceFormat);
        }
        if (args.target) cmdArgs.push("--target", args.target);
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          resource: args.name,
          action: "poolDefine",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    poolUndefine: {
      description: "Undefine a storage pool (remove persistent config)",
      arguments: z.object({ name: z.string().describe("Pool name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["pool-undefine", args.name]);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          resource: args.name,
          action: "poolUndefine",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    poolAutostart: {
      description: "Enable or disable autostart for a storage pool",
      arguments: z.object({
        name: z.string().describe("Pool name"),
        enabled: z.boolean().describe("true to enable, false to disable"),
      }),
      execute: async (
        args: { name: string; enabled: boolean },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = args.enabled
          ? ["pool-autostart", args.name]
          : ["pool-autostart", "--disable", args.name];
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          resource: args.name,
          action: "poolAutostart",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    poolRefresh: {
      description: "Refresh a storage pool to discover new volumes",
      arguments: z.object({ name: z.string().describe("Pool name") }),
      execute: async (args: { name: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, ["pool-refresh", args.name]);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          resource: args.name,
          action: "poolRefresh",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    // ==================== Storage Volumes ====================

    volList: {
      description: "List all volumes in a storage pool",
      arguments: z.object({ pool: z.string().describe("Pool name") }),
      execute: async (args: { pool: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, [
          "vol-list",
          args.pool,
          "--details",
        ]);
        const rawVols = parseVolList(result.stdout);
        const volumes = [];
        for (const v of rawVols) {
          const info = parseKV(
            (await virsh(uri, [
              "vol-info",
              v.name,
              "--pool",
              args.pool,
            ])).stdout,
          );
          volumes.push({
            name: v.name,
            pool: args.pool,
            type: info["Type"] || "",
            capacity: info["Capacity"] || "",
            allocation: info["Allocation"] || "",
            path: v.path,
          });
        }
        context.logger.info(`${volumes.length} volumes in pool ${args.pool}`);
        for (const v of volumes) {
          context.logger.info(`  ${v.name}: ${v.type}, ${v.capacity}`);
        }
        const handle = await context.writeResource(
          "volume",
          `${args.pool}-list`,
          {
            pool: args.pool,
            volumes,
            count: volumes.length,
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    volGet: {
      description: "Get detailed info for a storage volume including XML",
      arguments: z.object({
        name: z.string().describe("Volume name"),
        pool: z.string().describe("Pool name"),
      }),
      execute: async (args: { name: string; pool: string }, context: any) => {
        const { uri } = context.globalArgs;
        const [infoResult, xmlResult, pathResult] = await Promise.all([
          virsh(uri, ["vol-info", args.name, "--pool", args.pool]),
          virsh(uri, ["vol-dumpxml", args.name, "--pool", args.pool]),
          virsh(uri, ["vol-path", args.name, "--pool", args.pool]),
        ]);
        const info = parseKV(infoResult.stdout);
        const data = {
          name: args.name,
          pool: args.pool,
          type: info["Type"] || "",
          capacity: info["Capacity"] || "",
          allocation: info["Allocation"] || "",
          path: pathResult.stdout.trim(),
          xml: xmlResult.stdout,
          timestamp: new Date().toISOString(),
        };
        context.logger.info(
          `${data.name}: ${data.type}, capacity=${data.capacity}, path=${data.path}`,
        );
        const handle = await context.writeResource(
          "volume",
          `${args.pool}-${args.name}`,
          data,
        );
        return { dataHandles: [handle] };
      },
    },

    volCreate: {
      description: "Create a new storage volume",
      arguments: z.object({
        pool: z.string().describe("Pool name"),
        name: z.string().describe("Volume name"),
        capacity: z.string().describe(
          "Capacity with unit (e.g. 10G, 500M, 1T)",
        ),
        format: z.enum(["qcow2", "raw", "vmdk"]).default("qcow2").describe(
          "Volume format",
        ),
        allocation: z.string().optional().describe(
          "Initial allocation with unit (for thin provisioning, e.g. 0)",
        ),
      }),
      execute: async (
        args: {
          pool: string;
          name: string;
          capacity: string;
          format: string;
          allocation?: string;
        },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = [
          "vol-create-as",
          args.pool,
          args.name,
          args.capacity,
          "--format",
          args.format,
        ];
        if (args.allocation) cmdArgs.push("--allocation", args.allocation);
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          resource: `${args.pool}/${args.name}`,
          action: "volCreate",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    volDelete: {
      description: "Delete a storage volume",
      arguments: z.object({
        name: z.string().describe("Volume name"),
        pool: z.string().describe("Pool name"),
      }),
      execute: async (args: { name: string; pool: string }, context: any) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, [
          "vol-delete",
          args.name,
          "--pool",
          args.pool,
        ]);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          resource: `${args.pool}/${args.name}`,
          action: "volDelete",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    volResize: {
      description: "Resize a storage volume",
      arguments: z.object({
        name: z.string().describe("Volume name"),
        pool: z.string().describe("Pool name"),
        capacity: z.string().describe("New capacity with unit (e.g. 20G)"),
        shrink: z.boolean().default(false).describe(
          "Allow shrinking (data loss risk)",
        ),
      }),
      execute: async (
        args: { name: string; pool: string; capacity: string; shrink: boolean },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const cmdArgs = [
          "vol-resize",
          args.name,
          args.capacity,
          "--pool",
          args.pool,
        ];
        if (args.shrink) cmdArgs.push("--shrink");
        const result = await virsh(uri, cmdArgs);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource("actionResult", args.name, {
          resource: `${args.pool}/${args.name}`,
          action: "volResize",
          message: result.stdout.trim(),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    volClone: {
      description: "Clone a storage volume",
      arguments: z.object({
        name: z.string().describe("Source volume name"),
        pool: z.string().describe("Pool name"),
        newName: z.string().describe("New cloned volume name"),
      }),
      execute: async (
        args: { name: string; pool: string; newName: string },
        context: any,
      ) => {
        const { uri } = context.globalArgs;
        const result = await virsh(uri, [
          "vol-clone",
          args.name,
          args.newName,
          "--pool",
          args.pool,
        ]);
        context.logger.info(result.stdout.trim());
        const handle = await context.writeResource(
          "actionResult",
          args.newName,
          {
            resource: `${args.pool}/${args.newName}`,
            action: "volClone",
            message: result.stdout.trim(),
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
