# Xirang plugin privacy policy

Effective date: 2026-10-20. Applies to the Xirang / 息壤 plugin from version 0.1.2.

## Summary

The plugin does not collect, transmit, sell, or retain personal data. It has no account, hosted service, telemetry, analytics, MCP server, or hooks. The author receives no data from your use of it.

## What runs locally

- The seven skills are instructions for your AI host. They ask the host to run commands in the project you choose, subject to your host and project approval rules.
- `scripts/inspect-project.cjs` reads local project metadata (rule files, entry points, ownership baselines and the Git `origin` URL) and prints a report to the terminal. It writes nothing and sends nothing over the network.

The triage, verification and evaluation workflows can involve feedback, project paths, task evidence, version identifiers and test data. Minimize and redact samples before sharing them with an AI host. Project tools may write local reports, budgets and recovery records under their own retention settings. The plugin does not schedule those tools or upload samples to a central service.

## Network access you may authorize

Project commands started through the skills can contact services you already use:

- GitHub, with the token kept in the project's ignored `.env.local`, for fetches, pushes and pull requests of your own repository.
- The public Xirang template repository on GitHub, fetched anonymously over HTTPS without credentials, when you update the template.

- Explicitly approved test environments or model providers for verification or evaluation. Offline evaluation requires neither.

Those requests go directly from your machine to the service and follow that service's privacy policy. The plugin never asks you to paste credentials into a chat and does not store them.

## Your AI host

Conversation content, file contents and command output that your host reads are processed by the host and its model provider under their own terms and privacy policies, not by this plugin.

## Changes and contact

Changes are published in this file and the repository changelog. Questions or reports: [GitHub Issues](https://github.com/hollisyao2024/PromptsEngineering/issues). Do not include tokens or project secrets.
