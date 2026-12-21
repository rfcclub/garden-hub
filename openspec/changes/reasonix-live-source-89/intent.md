# Reasonix single-runtime live source

## Problem
The session projection needs bounded, read-only Reasonix observations without treating partial endpoint failures as complete coverage.

## Desired outcome
Provide an injectable single-runtime source for GET status and inbox, retaining usable partial rows.

## Non-goals
No host wiring, credentials, deployment, write actions, or live verification.

## Constraints
Use a host-injected client, default timeout 2000 ms and maximum 4000 ms, schema 3 inbox, and bounds of 1000 inbox items and 100 decisions before validation or mapping. Preserve session-read-89 unchanged.

## Intent Approval

Status: APPROVED

Date: 2026-12-21

This separate intent was approved under delegated #89 scope. Implementation and bounds WIP preceded this dossier; this record does not claim otherwise. The input bounds were reviewed before publication.
