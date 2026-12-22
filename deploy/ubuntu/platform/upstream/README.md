# UI source forks

These are source-level forks of selected stylesheets, pinned to upstream Git commits. The pristine files here are for comparison. Only the adapted rules in static/forks.css are served, with attribution and licenses in static/. No upstream application, account system or telemetry is installed.

- [langflow-ai/langflow](https://github.com/langflow-ai/langflow/blob/28adacade959d86f06041b86154a5cdefc86b3f1/src/frontend/src/style/classes.css) → langflow.source (MIT)
- [LibreChat-AI/LibreChat](https://github.com/LibreChat-AI/LibreChat/blob/f445c04b73675af84b80c66b4fa9c62a919620a8/client/src/style.css) → librechat.source (MIT)
- [infiniflow/ragflow](https://github.com/infiniflow/ragflow/blob/99b71423cfb31fbd251592837c3c4bc8c7ff2cbb/web/src/pages/dataflow-result/components/chunk-card/index.module.less) → ragflow.source (Apache-2.0)

The Langflow node focus and handle styles are adapted for a vertical sequential editor. LibreChat's chrome height, transitions and scrollbar styles use the local sidebar tokens. The RAGFlow chunk card and ellipsis mixins are ported from Less to scoped CSS. The portal templates, workflow engine and ownership model are local implementations.
