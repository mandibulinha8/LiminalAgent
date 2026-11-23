# Security policy

## Supported versions

Liminal is pre-release software. Only the latest source revision is currently supported with security fixes.

## Reporting

Do not open a public issue containing credentials, private repository content, or an exploitable proof of concept. Contact the repository owner privately and include the smallest safe reproduction possible.

## Trust boundary

Liminal executes model-selected tools in the chosen workspace. Keep edit and shell permissions set to `ask` when operating on untrusted repositories. Review cloud handoffs and diffs before approval. Secret detection is defense in depth and cannot guarantee that every sensitive value will be recognized.
