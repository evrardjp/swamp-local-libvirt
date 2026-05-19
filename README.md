# @evrardjp/local-libvirt

Manage local libvirt/QEMU-KVM virtual machines, networks, storage pools, and
host resources via `virsh` — without SSH. Designed for workstations and homelab
servers where the libvirt daemon runs locally or via a custom URI.

A fork of `@magistr/libvirt` adapted for non-SSH (local or custom URI)
connections.

## Models

| Model | Description |
|-------|-------------|
| `@evrardjp/local-libvirt/vm` | VM lifecycle, snapshots, monitoring, disk/NIC management |
| `@evrardjp/local-libvirt/network` | Virtual network lifecycle and DHCP lease inspection |
| `@evrardjp/local-libvirt/storage` | Storage pool and volume management |
| `@evrardjp/local-libvirt/host` | Hypervisor host info, capabilities, and node stats |

## Prerequisites

- `libvirt-client` (provides `virsh`) installed on the executing host
- Libvirt daemon running and accessible via the target URI

## Installation

```bash
swamp extension pull @evrardjp/local-libvirt
```

## Quick Start

List all VMs on the default local URI:

```bash
swamp model method run my-host list --model-type @evrardjp/local-libvirt/vm
```

List VMs on a remote host over TCP:

```bash
swamp model method run my-host list \
  --model-type @evrardjp/local-libvirt/vm \
  --global-args '{"uri": "qemu+tcp://192.168.1.10/system"}'
```

Get detailed info for a specific VM:

```bash
swamp model method run my-host get \
  --model-type @evrardjp/local-libvirt/vm \
  --args '{"name": "my-vm"}'
```

## Connection URIs

The `uri` global argument accepts any libvirt connection URI. The default is
`qemu:///system`.

```
qemu:///system            # local system daemon (default)
qemu:///session           # local session daemon (user-space)
qemu+unix:///system       # explicit local Unix socket
qemu+tcp://host/system    # remote over TCP (no TLS)
qemu+ssh://user@host/system  # remote over SSH
```

## VM Model (`@evrardjp/local-libvirt/vm`)

Full domain lifecycle management:

**Introspection:** `list`, `get`, `dumpxml`

**Lifecycle:** `define`, `undefine`, `rename`, `start`, `stop`, `forceStop`,
`restart`, `reset`, `suspend`, `resume`, `save`, `restore`, `autostart`

**Resource tuning:** `setVcpus`, `setMemory`

**Device hotplug:** `attachDisk`, `detachDisk`, `attachInterface`,
`detachInterface`, `changeMedia`

**Snapshots:** `snapshotCreate`, `snapshotList`, `snapshotInfo`,
`snapshotRevert`, `snapshotDelete`, `snapshotDumpxml`

**Monitoring:** `blockList`, `blockStats`, `interfaceList`, `interfaceAddresses`,
`interfaceStats`, `memoryStats`, `cpuStats`, `domstats`

**Guest agent:** `guestInfo`, `setUserPassword`

### Example: create and boot a VM from XML

```bash
# Define a VM from XML, then start it
swamp model method run my-host define \
  --model-type @evrardjp/local-libvirt/vm \
  --args '{"xml": "<domain type=\"kvm\"><name>test</name>...</domain>"}'

swamp model method run my-host start \
  --model-type @evrardjp/local-libvirt/vm \
  --args '{"name": "test"}'
```

### Example: snapshot workflow

```bash
# Create a snapshot before risky changes
swamp model method run my-host snapshotCreate \
  --model-type @evrardjp/local-libvirt/vm \
  --args '{"name": "test", "snapshotName": "before-upgrade", "description": "pre-upgrade checkpoint"}'

# Revert if needed
swamp model method run my-host snapshotRevert \
  --model-type @evrardjp/local-libvirt/vm \
  --args '{"name": "test", "snapshotName": "before-upgrade"}'
```

## Network Model (`@evrardjp/local-libvirt/network`)

**Introspection:** `list`, `get`, `dumpxml`

**Lifecycle:** `define`, `undefine`, `start`, `stop`, `autostart`

**DHCP:** `dhcpLeases` — lists active DHCP leases with IP, MAC, and hostname

## Storage Model (`@evrardjp/local-libvirt/storage`)

**Pools:** `poolList`, `poolGet`, `poolStart`, `poolStop`, `poolDefine`,
`poolUndefine`, `poolAutostart`, `poolRefresh`

**Volumes:** `volList`, `volGet`, `volCreate`, `volDelete`, `volResize`,
`volClone`

### Example: create a 20 GiB qcow2 volume

```bash
swamp model method run my-host volCreate \
  --model-type @evrardjp/local-libvirt/storage \
  --args '{"pool": "default", "name": "myvm.qcow2", "capacity": "20G", "format": "qcow2"}'
```

## Host Model (`@evrardjp/local-libvirt/host`)

**Info:** `info` — CPU model, count, topology, RAM, libvirt and hypervisor versions

**Diagnostics:** `capabilities`, `sysinfo`

**Live stats:** `cpuStats`, `memStats`

**Devices:** `deviceList` — enumerate PCI, USB, network, and storage controllers

## License

MIT — see [LICENSE.txt](LICENSE.txt)
