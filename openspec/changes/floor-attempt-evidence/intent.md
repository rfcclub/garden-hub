# Intent

Connect the Floor work-order view to ANIMA attempt evidence (part of #217), preserving the existing workload list and its legacy data contract.

## Success Criteria

- The read-only API exposes current evidence and execution counts for permitted repositories, without returning historical attempt rows.
- Missing, malformed or unconfigured evidence is unavailable with null counts while existing workload rows remain visible.
- The Floor distinguishes running, reserved, stale and unknown execution evidence and labels running counts separately from order counts. It never uses a reservation alone to claim execution.

## Intent Approval

Status: APPROVED

Approved by: Coda (delegated owner approval)
Date: 2026-12-23
