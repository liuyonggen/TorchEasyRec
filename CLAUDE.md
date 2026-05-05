# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

TorchEasyRec (`tzrec`) is a PyTorch/TorchRec-based recommendation framework covering matching, ranking, multi-task, and generative-recommendation models. Pinned versions: Python 3.10/3.11/3.12, `torch==2.10.0`, `torchrec==1.5.0`, `fbgemm-gpu==1.5.0`. Most workflows assume CUDA (GPU) but a CPU-only path exists.

## First-time setup

Protobuf code generation must happen before anything else — without it, `import tzrec` fails because `tzrec/protos/*_pb2.py` / `*_pb2.pyi` are gitignored generated artifacts.

```bash
pip install -r requirements.txt        # use requirements-cpu.txt / requirements-cu126.txt / requirements-cu129.txt for hardware-specific stacks
bash scripts/gen_proto.sh              # generates tzrec/protos/*_pb2.py(i) — required before any import
pre-commit install                     # enforces ruff/mdformat/license-header on commit
```

`scripts/gen_proto.sh` downloads `protoc-gen-doc` from an Aliyun OSS bucket on first run, so the `protoc/` directory it creates is expected and gitignored.

## Common commands

Tests, lint, type-check:

```bash
# Full test suite (also installs deps + regenerates proto + downloads test data)
bash scripts/ci/ci_test.sh             # GPU
bash scripts/ci/ci_test_cpu.sh         # CPU

# Run all unit tests directly (deps + proto already in place)
PYTHONPATH=. MKL_THREADING_LAYER=GNU python tzrec/tests/run.py

# Run a single test (note: invoke the test module directly, NOT via unittest -m)
python -m tzrec.modules.fm_test FactorizationMachineTest.test_fm_0

# List every test that would run
PYTHONPATH=. python tzrec/tests/run.py --list_tests

# Lint / format / static type check
pre-commit run -a
python scripts/pyre_check.py           # filters known-noisy errors; exits non-zero on real issues
```

`tzrec/tests/run.py` is a custom runner. Tests matching `SUBPROC_TEST_PATTERN` (dataset, sampler, ODPS, parquet, TDM `gen_tree`, EasyRec→tzrec converter) are spawned in fresh subprocesses to avoid global-state fork issues — keep new dataset/sampler tests on this list if they touch process-wide state. `MKL_THREADING_LAYER=GNU` and `PYTHONPATH=.` are required.

Build & ship:

```bash
bash scripts/build_wheel.sh nightly    # or `release`; runs gen_proto.sh internally
bash scripts/build_docker.sh           # builds cpu / cu126 / cu129 images
```

## Running training / eval / export / predict

CLI entry points live at the top of the package and all delegate to `tzrec/main.py`. Distributed training is the default — even single-node runs use `torchrun`.

```bash
torchrun --nnodes=1 --nproc-per-node=2 -m tzrec.train_eval \
    --pipeline_config_path examples/multi_tower_din_taobao.config \
    --train_input_path ... --eval_input_path ... --model_dir experiments/...

python -m tzrec.eval     --pipeline_config_path ... [--checkpoint_path ...]
python -m tzrec.export   --pipeline_config_path ... --export_dir ...
python -m tzrec.predict  --pipeline_config_path ...   # checkpoint mode
python -m tzrec.predict  --scripted_model_path ...    # exported-model mode
```

Every CLI accepts `--edit_config_json` to overlay arbitrary fields onto the pipeline config without editing the file, e.g. `'{"model_dir":"...","feature_configs[0].raw_feature.boundaries":[4,5,6,7]}'`.

## Architecture

### Configuration is the program

A run is fully described by an `EasyRecConfig` text-protobuf (see `tzrec/protos/pipeline.proto` and the `examples/*.config` files). The proto composes:

- `DataConfig` (input format, FG mode, sampler) → `tzrec/protos/data.proto`
- `FeatureConfig[]` (one per feature) → `tzrec/protos/feature.proto`
- `ModelConfig` with a `oneof model { DLRM | DeepFM | MMoE | DSSM | TDM | … }` → `tzrec/protos/model.proto` and `tzrec/protos/models/*.proto`
- `TrainConfig` / `EvalConfig` / `ExportConfig`

`tzrec/main.py` reads the proto, builds features → dataloader → model → optimizer → train pipeline. The same `main.py` exposes `train_and_evaluate`, `evaluate`, `export`, `predict`, `predict_checkpoint` — the CLI scripts are thin wrappers.

### Plugin-via-registry pattern

Models, features, and datasets are looked up by **class name string** at runtime. The mechanism (in `tzrec/utils/load_class.py`):

1. `get_register_class_meta(_CLASS_MAP)` returns a metaclass that registers every subclass into a module-level dict.
2. `BaseModel`, `BaseFeature`, `BaseDataset` use this metaclass — so importing `tzrec.models.dssm` is enough to make `"DSSM"` resolvable via `BaseModel.create_class("DSSM")`.
3. `tzrec/__init__.py` calls `auto_import()`, which walks `tzrec/models`, `tzrec/datasets`, and `tzrec/features` and imports every non-`_test.py` module so registries are populated before `main.py` runs.

Implication: a new model/feature/dataset is wired up by (a) defining a `*.proto` message and adding it to the relevant `oneof`, (b) regenerating proto, (c) creating a class with the same name as the proto message under `tzrec/models|features|datasets/`. No central dispatch table to edit. The proto-message-name → class-name mapping is the contract.

### Model class hierarchy

`BaseModel` (`tzrec/models/model.py`) — defines `predict`, `init_loss`, `loss`, `init_metric`, `update_metric`, `compute_metric`. Wrapped at training time by `TrainWrapper` / `ScriptWrapper` / `PredictWrapper`. Subclassed by:

- `RankModel` (`rank_model.py`) — single-task ranking; concrete: DeepFM, DLRM, DCN(v2), MaskNet, WuKong, MultiTower(+DIN), WideAndDeep, xDeepFM, RocketLaunching.
- `MultiTaskRank` (`multi_task_rank.py`) — MMoE, PLE, DBMTL, PEPNet, DC2VR, DLRM-HSTU, UltraHSTU.
- `MatchModel` (`match_model.py`) — two-tower matching; concrete: DSSM(+v2), DAT, MIND, HSTUMatch.
- `TDM` (`tdm.py`) — tree-based deep retrieval (uses `tzrec/tools/tdm/` for tree gen).

### Layered modules

`tzrec/modules/` holds reusable `nn.Module`s (MLP, embedding, MMoE/PLE blocks, attention/sequence encoders, capsule for MIND, MaskNet block, FM, …) — each paired with a `*_test.py`. `tzrec/modules/gr/` is the generative-recommendation stack (HSTU transducer, action/content/positional encoders, pre/postprocessors).

`tzrec/ops/` contains low-level attention/jagged-tensor/layernorm kernels with three backends:

- `_pytorch/` — reference PyTorch implementation
- `_triton/` — Triton kernels
- `_cuda/` — CUTLASS kernels (HSTU)

The active backend is selected by the `Kernel` enum in `model.proto` (`PYTORCH | TRITON | CUTLASS`) and threaded through via `model.set_kernel(...)` in `main.py`. When changing kernel code, run the parity tests in `tzrec/ops/*_test.py` and the benchmarks in `tzrec/ops/benchmarks/`.

### Features and FG (Feature Generation)

`BaseFeature` in `tzrec/features/feature.py` is parameterized by `FgMode` (`FG_NONE | FG_NORMAL | FG_DAG | FG_BUCKETIZE_ONLY`). `pyfg` (vendored wheel) computes features identically at training and serving time, which is the framework's headline guarantee. `SINGLE_INPUT_FEATURE_CLASSES = ["IdFeature", "RawFeature", "TokenizeFeature", "CombineFeature"]` gates how features get parsed when FG is encoded vs. raw.

### Sharded embeddings

`EmbeddingGroup` (`tzrec/modules/embedding.py`) wraps TorchRec `EmbeddingBagCollection` / `EmbeddingCollection`. `tzrec/utils/plan_util.py::create_planner` produces a sharding plan; `dist_util.DistributedModelParallel` wraps the model. Zero-collision hashing with eviction (LFU/LRU/DistanceLFU) is configured via the `ZeroCollisionHash` proto and routed to either TorchRec's `MCHManagedCollisionModule` or NVIDIA `dynamicemb` (extra dependency in `requirements/extra.txt`).

### Acceleration & export

`tzrec/acc/` — `aot_utils` (AOTInductor), `trt_utils` (TensorRT-LRT), `utils` (mixed-precision FP16/BF16). Export goes through `tzrec/utils/export_util.py::export_model` and produces a TorchScript / AOT / TRT artifact suitable for PAI-EAS deployment.

### Tools (CLI utilities, not core training)

`tzrec/tools/` are standalone scripts: `add_feature_info_to_config.py`, `convert_easyrec_config_to_tzrec_config.py`, `feature_selection.py`, `create_faiss_index.py`, `create_fg_json.py`, `hitrate.py`, plus subdirs `tdm/` (tree build/cluster/retrieval), `dynamicemb/`.

## Conventions

- **Style:** ruff for lint/format, Google-style docstrings (configured in `.ruff.toml`). `*_test.py` files and everything under `tzrec/ops/` are exempt from docstring rules. Pyre is `strict` (`.pyre_configuration`); add ignores to `scripts/pyre_check.py::IGNORE_PATTERNS` only when an error is genuinely a third-party stub gap.
- **License header:** inserted automatically by the pre-commit `insert-license` hook from `data/.license_header.txt` — don't add it by hand.
- **Tests are co-located** with the code they test (`tzrec/foo/bar.py` ↔ `tzrec/foo/bar_test.py`) and discovered via `*_test.py` glob. New tests that touch global state (CUDA context init, fork-unsafe libs, ODPS sessions) need to be added to `SUBPROC_TEST_PATTERN` in `tzrec/tests/run.py` so the runner spawns them in a subprocess.
- **Generated files (`*_pb2.py`, `*_pb2.pyi`) are not committed** — always re-run `scripts/gen_proto.sh` after editing any `.proto`.
- **Adding a new model:** define a proto message in `tzrec/protos/models/<group>.proto`, add it to the `oneof model` in `tzrec/protos/model.proto`, regen proto, then create `tzrec/models/<name>.py` with a class whose name matches the proto field's message type (e.g. `DeepFM`, not `DeepFm`). Subclass `RankModel` / `MultiTaskRank` / `MatchModel` as appropriate and add a `*_test.py` next to it.

## CI surface

GitHub workflows in `.github/workflows/`:

- `unittest_ci.yml` (GPU PR) / `unittest_cpu_ci.yml` (CPU PR) / `unittest_nightly.yml` — invoke `scripts/ci/ci_test*.sh`.
- `codestyle_ci.yml` — pre-commit on PRs.
- `pytyping_ci.yml` — `scripts/pyre_check.py`.
- `buildtest_ci.yml` — `scripts/build_wheel.sh nightly` then verify `import tzrec` from the wheel.
- `benchmark.yml` — runs `tzrec/benchmark/benchmark.py` on a schedule.
- `code_review.yml` — Claude-based PR review triggered by the `claude-review` label.
