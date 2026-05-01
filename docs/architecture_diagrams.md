# TorchEasyRec 架构与流程图

本文档汇总 TorchEasyRec 的总体架构图和主流程图（Mermaid）。GitHub、VSCode（带 Mermaid 插件）、Obsidian、Typora 等均可直接渲染。

---

## 1. 总体架构图

```mermaid
flowchart TB
    subgraph CLI["CLI 入口 (tzrec/*.py)"]
        T[train_eval.py]
        E[eval.py]
        P[predict.py]
        X[export.py]
    end

    M["main.py<br/>train_and_evaluate / evaluate /<br/>predict / predict_checkpoint / export"]

    T --> M
    E --> M
    P --> M
    X --> M

    subgraph CFG["配置层 (tzrec/protos)"]
        PIPE[pipeline.proto]
        DATA[data.proto]
        FEAT[feature.proto]
        MODEL[model.proto]
        TRAIN["train.proto + optimizer.proto"]
        EVAL["eval.proto + metric.proto"]
        LOSS[loss.proto]
        EXP[export.proto]
    end

    M -. 加载 .-> PIPE

    subgraph CORE["核心装配层 (tzrec/utils, tzrec/optim)"]
        CFGU[config_util]
        CKPT[checkpoint_util]
        DIST["dist_util / plan_util"]
        EXPU[export_util]
        OPTB[optimizer_builder]
    end

    M --> CFGU
    M --> CKPT
    M --> DIST
    M --> EXPU
    M --> OPTB

    subgraph DATAL["数据层 (tzrec/datasets)"]
        DS["BaseDataset / DataLoader"]
        DSI["CSV / Parquet / ODPS / Kafka<br/>Reader & Writer"]
        DP["DataParser → Batch"]
        SMP["Sampler / TDMSampler"]
    end

    subgraph FEATL["特征层 (tzrec/features)"]
        BF[BaseFeature]
        FT["Id / Raw / Tokenize / Combo /<br/>Lookup / Match / Expr / KV ..."]
    end

    subgraph MODL["模型层 (tzrec/models)"]
        BM[BaseModel]
        RM["RankModel<br/>DeepFM/DCN/DLRM/MaskNet/<br/>MultiTower/TDM/WuKong ..."]
        MM["MatchModel<br/>DSSM/DSSMv2/MIND/DAT/HSTUMatch"]
        MTL["MultiTaskRank<br/>MMoE/PLE/DBMTL/PEPNet/DC2VR"]
        WRP["TrainWrapper / PredictWrapper /<br/>ScriptWrapper / TowerWrapper"]
    end

    subgraph BLK["神经网络积木 (tzrec/modules + tzrec/ops)"]
        EG["EmbeddingGroup<br/>(TorchRec 集成)"]
        MLP["MLP / Activation / Norm"]
        SEQ["DIN / SelfAttn / HSTU / Pooling"]
        ITX["Cross / CIN / FM / Interaction"]
        MT["MMoE / TaskTower / Gate (EPNet/PPNet)"]
        OPS["ops/_cuda + _triton + _pytorch<br/>HSTU attn / jagged / pos / layernorm"]
    end

    subgraph LM["训练辅助 (tzrec/loss, metrics, optim, acc)"]
        L["Focal / JRC / Pareto-MTL"]
        ME["GroupedAUC / XAUC / DecayAUC / Recall@K"]
        OP["TZRecOptimizer + sparse/dense/part 优化器<br/>+ LRScheduler"]
        AC["acc/ TRT / AOT / TF32"]
    end

    M --> DATAL
    M --> FEATL
    M --> MODL

    DATAL --> DP
    DP --> FEATL
    FEATL --> MODL
    MODL --> BLK
    BLK --> OPS
    MODL --> LM
```

---

## 2. 训练 + 评估流程（`train_and_evaluate`）

```mermaid
flowchart TD
    A[CLI: train_eval.py] --> B[load PipelineConfig]
    B --> C["init_process_group / TF32"]
    C --> D["_create_features<br/>features = BaseFeature 列表"]
    D --> E["create_dataloader<br/>train + eval"]
    E --> F{"找 ckpt?"}
    F -- continue_train --> G[restore dataloader_state]
    F -- 全新 --> H[skip]
    G --> I["_create_model<br/>BaseModel.create_class"]
    H --> I
    I --> J["TrainWrapper<br/>(AMP + init_loss + init_metric)"]
    J --> K["apply_optimizer_in_backward<br/>对 sparse 参数"]
    K --> L["create_planner + collective_plan<br/>(TorchRec sharding)"]
    L --> M["DistributedModelParallel<br/>(DDP + sharded)"]
    M --> N["create_dense_optimizer +<br/>create_part_optimizer (regex 分组)"]
    N --> O["CombinedOptimizer +<br/>GradientClippingOptimizer +<br/>TZRecOptimizer (grad_scaler/accum)"]
    O --> P["create LR schedulers<br/>(sparse / dense / part)"]
    P --> Q[_train_and_evaluate]
    Q --> R{"epoch 循环"}
    R --> S["create_train_pipeline<br/>(TorchRec PipelineProgress)"]
    S --> T["restore_model 若有 ckpt"]
    T --> U{"step 循环"}
    U --> V["pipeline.progress(iter)<br/>→ losses/predictions/batch"]
    V --> W["update_train_metric +<br/>_log_train (TB / 进度)"]
    W --> X["lr.step (非 by_epoch)"]
    X --> Y{"save_steps?"}
    Y -- yes --> Z1["save_model + save_dataloader_state"]
    Z1 --> Z2["_evaluate(eval_dl)"]
    Z2 --> U
    Y -- no --> U
    U -- StopIteration --> R2{"by_epoch save?"}
    R2 --> R
    R -- 完成 --> END["final ckpt + final eval"]
```

---

## 3. 仅评估流程（`evaluate`）

```mermaid
flowchart LR
    A[eval.py] --> B[load PipelineConfig]
    B --> C[init_process_group]
    C --> D[_create_features]
    D --> E["create_dataloader<br/>(Mode.EVAL)"]
    E --> F["_create_model + TrainWrapper"]
    F --> G["create_planner + DMP"]
    G --> H["checkpoint_util.restore_model"]
    H --> I["_evaluate<br/>pipeline.progress + update_metric"]
    I --> J["compute_metric → JSON & TB"]
```

---

## 4. 模型导出流程（`export`）

```mermaid
flowchart LR
    A[export.py] --> B[load PipelineConfig]
    B --> C["_create_features + _create_model"]
    C --> D["ScriptWrapper(model)"]
    D --> E["DMP + restore_model"]
    E --> F{"model 类型?"}
    F -- MatchModel --> F1["user_tower / item_tower<br/>分别导出 (TowerWrapper)"]
    F -- TDM --> F2["embedding 模块 + 主模型<br/>分开导出"]
    F -- 其它 --> F3["整体导出"]
    F1 --> G[export_util.export_model]
    F2 --> G
    F3 --> G
    G --> H{"compile?"}
    H -- TorchScript --> H1["torch.jit.script + save"]
    H -- TensorRT --> H2["trt_utils 编译 + save"]
    H -- AOT --> H3["AOTInductor compile"]
    H1 --> I["scripted/ + assets + config"]
    H2 --> I
    H3 --> I
```

---

## 5. 推理流程（`predict` / `predict_checkpoint`）

```mermaid
flowchart LR
    subgraph PRED["predict (跑导出后的 scripted 模型)"]
        A1[predict.py] --> B1["load TorchScript / TRT / AOT"]
        B1 --> C1["create_dataloader(Mode.PREDICT)<br/>+ create_writer"]
        C1 --> D1["Forward Thread:<br/>batch → model → predictions"]
        D1 --> E1["Write Thread:<br/>writer 异步落盘"]
        E1 --> F1[("parquet/csv/odps/kafka")]
    end

    subgraph PCKPT["predict_checkpoint (直接用 ckpt)"]
        A2["predict.py --use_checkpoint"] --> B2["_create_model + PredictWrapper"]
        B2 --> C2["DMP + restore_model"]
        C2 --> D2["create_dataloader(Mode.PREDICT)"]
        D2 --> E2["pipeline.progress → predictions"]
        E2 --> F2["writer 写出"]
    end
```

---

## 6. 模型类层次

```mermaid
classDiagram
    class BaseModule {
        <<abstract>>
        +create_class(name)
    }
    class BaseModel {
        <<abstract>>
        +predict(batch)
        +init_loss()
        +loss(predictions, batch)
        +init_metric()
        +update_metric()
        +compute_metric()
        +sparse_parameters()
    }
    class RankModel {
        +EmbeddingGroup
        +variational_dropout
        +多 label / 多 loss 头
    }
    class MultiTaskRank {
        +多任务 tower
        +Pareto MTL 可选
    }
    class MatchModel {
        +user_tower
        +item_tower
        +sampled softmax / NCE
    }
    class MatchTower
    class MatchTowerWoEG
    class TrainWrapper {
        +AMP autocast
        +pareto loss
    }
    class PredictWrapper {
        +output_cols 裁剪
    }
    class ScriptWrapper {
        +torch.jit.script 友好
    }
    class TowerWrapper

    BaseModule <|-- BaseModel
    BaseModel <|-- RankModel
    BaseModel <|-- MatchModel
    RankModel <|-- MultiTaskRank
    RankModel <|-- DeepFM
    RankModel <|-- DCN
    RankModel <|-- DLRM
    RankModel <|-- MaskNet
    RankModel <|-- MultiTower
    RankModel <|-- TDM
    RankModel <|-- WuKong
    MultiTaskRank <|-- MMoE
    MultiTaskRank <|-- PLE
    MultiTaskRank <|-- DBMTL
    MultiTaskRank <|-- PEPNet
    MultiTaskRank <|-- DC2VR
    MatchModel <|-- DSSM
    MatchModel <|-- DSSMV2
    MatchModel <|-- MIND
    MatchModel <|-- DAT
    MatchModel <|-- HSTUMatch
    BaseModule <|-- TrainWrapper
    BaseModule <|-- PredictWrapper
    BaseModule <|-- ScriptWrapper
    MatchTower <|-- TowerWrapper
```

---

## 7. 配置层（PipelineConfig）结构

```mermaid
flowchart LR
    PIPE["PipelineConfig<br/>(pipeline.proto)"]
    PIPE --> TC["TrainConfig (train.proto)<br/>epochs/steps、save、grad_scaler、grad_clipping、TB"]
    PIPE --> EC["EvalConfig (eval.proto)"]
    PIPE --> DC["DataConfig (data.proto)<br/>dataset_type、sampler、fg_mode、batch_size"]
    PIPE --> FC["FeatureConfig[]<br/>(feature.proto)"]
    PIPE --> MC["ModelConfig (model.proto)<br/>kernel + feature_groups + oneof model"]
    PIPE --> XC["ExportConfig (export.proto)<br/>compile 后端、best 选择"]

    TC --> SO["sparse_optimizer<br/>(optimizer.proto)"]
    TC --> DO["dense_optimizer<br/>(optimizer.proto, 含 part)"]

    MC --> MD["models/*.proto<br/>DeepFM | DSSM | MMoE | ..."]
    FC --> FT["IdFeature / RawFeature /<br/>TokenizeFeature / Combo / Lookup / ..."]
```

---

## 8. 数据流（一个训练 step 内部）

```mermaid
sequenceDiagram
    autonumber
    participant DL as DataLoader (BaseDataset)
    participant DP as DataParser
    participant Pipe as TorchRec TrainPipeline
    participant Mod as DistributedModelParallel
    participant Wrap as TrainWrapper
    participant BM as BaseModel.predict
    participant Loss as BaseModel.loss
    participant Opt as TZRecOptimizer

    DL->>DP: RecordBatch (PyArrow)
    DP-->>DL: Batch(sparse/dense/seq/labels/checkpoint_info)
    Pipe->>Mod: H2D + 异步预取
    Mod->>Wrap: forward(batch)
    Wrap->>BM: predict(batch)
    BM-->>Wrap: predictions
    Wrap->>Loss: loss(predictions, batch)
    Loss-->>Wrap: losses dict
    Wrap-->>Pipe: total_loss, (losses, predictions, batch)
    Pipe->>Opt: backward + step (含 sparse/dense/part)
    Opt-->>Mod: 参数更新
    Mod->>Mod: update_train_metric / 日志 / TB
```
