---
status: accepted
---

# Use cross-4096 port bands for External Browser Bridge

**External Browser Bridge** will bind and probe candidate loopback ports across multiple bands separated by more than 4,096 ports (`[47821, 47822, 47823, 47824, 37821, 37822, 57821, 57822]`) instead of a single contiguous 4-port block (`47821–47824`).

## Context

On Windows 11 with WSL2 `networkingMode=mirrored`, the Flow Steering Engine (`fse.sys`) / HNS dynamically reserves a contiguous block of 4,096 host TCP ports for the Linux guest's `ip_local_port_range` (verified locally at `44620–48715`). Because this reservation does not appear in `netstat` or `netsh excludedportrange` and returns `EADDRINUSE` on bind, any contiguous 4-port list inside that block causes every ZCode instance to fail bridge startup.

## Consequences

- Keeping the original `47821–47824` first preserves compatibility with existing extension installs while guaranteeing that at least two bands remain outside any single 4,096-port WSL2 mirrored reservation.
- Desktop main (`chromeExtensionProtocol.ts`) and the MV3 extension (`service-worker.js`) must keep this exact port list in sync; future maintainers must not "tidy" the ports back into a single contiguous range.
