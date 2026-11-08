# Graph Report - qa-competitors-text-corpus  (2026-10-31)

## Corpus Check
- Corpus is ~6,892 words - fits in a single context window. You may not need a graph.

## Summary
- 78 nodes · 145 edges · 9 communities
- Extraction: 90% EXTRACTED · 10% INFERRED · 1% AMBIGUOUS · INFERRED: 14 edges (avg confidence: 0.81)
- Token cost: 69,400 input · 0 output

## Community Hubs (Navigation)
- Compile-and-Heal Paradigm
- Stagehand DOM-AX Caching
- Momentic and QA Wolf Agents
- Autonoma Source Planning
- QA Wolf Mapping Pipelines
- Visual AI Grounding
- Playwright CLI Disk Offload
- Browser Use CDP
- Semantic Assertions

## God Nodes (most connected - your core abstractions)
1. `Technical Architectures of Agentic E2E Testing Platforms` - 21 edges
2. `Hybrid Compile-and-Heal Paradigm` - 10 edges
3. `Autonoma (autonoma-ai/autonoma)` - 10 edges
4. `Momentic (momentic.ai)` - 10 edges
5. `Local-First QA Agent Blueprint` - 9 edges
6. `mabl` - 8 edges
7. `Browserbase Stagehand v4` - 8 edges
8. `Playwright` - 8 edges
9. `QA Wolf Mapping AI` - 8 edges
10. `Model Context Protocol (MCP)` - 7 edges

## Surprising Connections (you probably didn't know these)
- `Autonoma (eslam-reda-div, LangChain/LangGraph)` --conceptually_related_to--> `Autonoma (autonoma-ai/autonoma)`  [AMBIGUOUS]
  AI QA Competitor Architectures.txt → AI QA Competitor Architectures.txt  _Bridges community 3 → community 1_
- `Browser Use` --semantically_similar_to--> `Shortest (antiwork/shortest)`  [INFERRED] [semantically similar]
  AI QA Competitor Architectures.txt → AI QA Competitor Architectures.txt  _Bridges community 7 → community 0_
- `Stagehand ActCache` --semantically_similar_to--> `Shiplight DRAFT-to-ACTION Enrichment`  [INFERRED] [semantically similar]
  AI QA Competitor Architectures.txt → AI QA Competitor Architectures.txt  _Bridges community 0 → community 1_
- `Technical Architectures of Agentic E2E Testing Platforms` --references--> `Browser Use`  [EXTRACTED]
  AI QA Competitor Architectures.txt → AI QA Competitor Architectures.txt  _Bridges community 1 → community 7_
- `Technical Architectures of Agentic E2E Testing Platforms` --cites--> `AI Testing Agent: What It Is and How It Works (Momentic)`  [EXTRACTED]
  AI QA Competitor Architectures.txt → AI QA Competitor Architectures.txt  _Bridges community 1 → community 2_

## Hyperedges (group relationships)
- **Autonoma Four-Agent E2E Pipeline** — ai_qa_competitor_architectures_planner_agent, ai_qa_competitor_architectures_impact_analysis_agent, ai_qa_competitor_architectures_browsing_agent, ai_qa_competitor_architectures_reviewer_agent [EXTRACTED 1.00]
- **QA Wolf Decoupled Event-Stream Mapping Pipeline** — ai_qa_competitor_architectures_mapping_ai, ai_qa_competitor_architectures_outline_pipeline, ai_qa_competitor_architectures_world_model_pipeline, ai_qa_competitor_architectures_qawolf_pom [EXTRACTED 1.00]
- **Self-Healing Locator Re-Resolution Architectures** — ai_qa_competitor_architectures_draft_enrichment, ai_qa_competitor_architectures_three_tier_healing, ai_qa_competitor_architectures_expert_system_healing, ai_qa_competitor_architectures_act_cache [INFERRED 0.85]

## Communities (9 total, 0 thin omitted)

### Community 0 - "Compile-and-Heal Paradigm"
Cohesion: 0.16
Nodes (18): Anthropic Claude API, The evolution towards Agentic Testing, illustrated by mabl (SII), YAML-TEST-LANGUAGE-SPEC.md (ShiplightAI), Deterministic Replay Phase, Shiplight DRAFT-to-ACTION Enrichment, mabl Probabilistic Expert-System Auto-Healing, Hybrid Compile-and-Heal Paradigm, Live-LLM Runtime Test Runner (+10 more)

### Community 1 - "Stagehand DOM-AX Caching"
Cohesion: 0.21
Nodes (14): Accessibility Tree Snapshot, Stagehand ActCache, Autonoma (eslam-reda-div, LangChain/LangGraph), Autonoma: A Hierarchical Multi-Agent Framework for End-to-End Workflow Automation (arXiv 2603.19270), Stagehand Issue #1555: Support Stable Selectors, Stagehand Issue #3321: act() string disables iframe auto-attach, Playwright Test Agents & MCP: 2026 Architecture Guide (TestQuality), Hybrid DOM-AX Snapshot (+6 more)

### Community 2 - "Momentic and QA Wolf Agents"
Cohesion: 0.31
Nodes (9): Appium, AI Testing Agent: What It Is and How It Works (Momentic), Terminal/IDE Coding Agents, Structured Evidence Bundle, Model Context Protocol (MCP), Momentic (momentic.ai), Momentic Perceive-Reason-Act Loop, QA Wolf (+1 more)

### Community 3 - "Autonoma Source Planning"
Cohesion: 0.29
Nodes (8): Momentic App Graph, Autonoma (autonoma-ai/autonoma), Autonoma: agentic end-to-end testing (Tom Piaggio), Test Description as Deletion Criterion, Autonoma Impact-Analysis (Diffs) Agent, Autonoma Planner Agent (@autonoma-ai/planner), Autonoma previewkit Environment Factory, Source-Derived Planning

### Community 4 - "QA Wolf Mapping Pipelines"
Cohesion: 0.29
Nodes (8): Teaching an Agent to Think Like a Tester (QA Wolf), Clean-Room Defect Reproduction, Published/Draft/Rejected Flow States, Two-Phased Goal-Directed Exploration, QA Wolf Mapping AI, Momentic Mo Exploratory QA Agent, QA Wolf Outline Pipeline, QA Wolf World Model Pipeline

### Community 5 - "Visual AI Grounding"
Cohesion: 0.29
Nodes (7): Autonoma Browsing/Execution Agent, Google Gemini, Moondream, Mutation-Based Ground Truth Harness, Visual-AI Perception Cycle, Autonoma Visual-AI (@autonoma/visual-ai), mabl Visual Assist

### Community 6 - "Playwright CLI Disk Offload"
Cohesion: 0.60
Nodes (6): Context Window Destruction, Decoupled State Perception, Local-First QA Agent Blueprint, Out-of-Band Disk Serialization, Playwright CLI + Skills (@playwright/cli), SKILL.md Skill Interface

### Community 7 - "Browser Use CDP"
Cohesion: 0.60
Nodes (5): Browser Use, Browser Use Issue #1821: Click not working as expected, Browser Use DomService, Browser Use DOMWatchdog, Browser Use selector_map

### Community 8 - "Semantic Assertions"
Cohesion: 1.00
Nodes (3): mabl GenAI Assertions, Jev Semantic Assertions, Semantic Assertions

## Ambiguous Edges - Review These
- `Autonoma (autonoma-ai/autonoma)` → `Autonoma (eslam-reda-div, LangChain/LangGraph)`  [AMBIGUOUS]
  AI QA Competitor Architectures.txt · relation: conceptually_related_to

## Knowledge Gaps
- **8 isolated node(s):** `Selector Caching`, `Two-Phased Goal-Directed Exploration`, `Published/Draft/Rejected Flow States`, `Test Description as Deletion Criterion`, `Mutation-Based Ground Truth Harness` (+3 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 8 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `Technical Architectures of Agentic E2E Testing Platforms` connect `Stagehand DOM-AX Caching` to `Compile-and-Heal Paradigm`, `Momentic and QA Wolf Agents`, `Autonoma Source Planning`, `QA Wolf Mapping Pipelines`, `Playwright CLI Disk Offload`, `Browser Use CDP`?**
  _High betweenness centrality (0.435) - this node is a cross-community bridge._
- **What connects `Selector Caching`, `Two-Phased Goal-Directed Exploration`, `Published/Draft/Rejected Flow States` to the rest of the system?**
  _8 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Why does `Autonoma (autonoma-ai/autonoma)` connect `Autonoma Source Planning` to `Compile-and-Heal Paradigm`, `Stagehand DOM-AX Caching`, `Momentic and QA Wolf Agents`, `Visual AI Grounding`?**
  _High betweenness centrality (0.251) - this node is a cross-community bridge._
- **Why does `Hybrid Compile-and-Heal Paradigm` connect `Compile-and-Heal Paradigm` to `Stagehand DOM-AX Caching`, `Momentic and QA Wolf Agents`, `Autonoma Source Planning`, `Playwright CLI Disk Offload`?**
  _High betweenness centrality (0.119) - this node is a cross-community bridge._

### Low-confidence Hints
_AMBIGUOUS edges — the extractor was unsure. Verify before acting on these._

- **What is the exact relationship between `Autonoma (autonoma-ai/autonoma)` and `Autonoma (eslam-reda-div, LangChain/LangGraph)`?**
  _Edge tagged AMBIGUOUS (relation: conceptually_related_to) - confidence is low._