# mesh-to-tiles

支持 OBJ、glTF / GLB、OSGB 倾斜摄影，高速转成 [3D Tiles 1.1](https://github.com/CesiumGS/3d-tiles)。

入口是同一个命令。`--input` 是文件时走 OBJ / glTF，输出隐式八叉树；是目录时走 OSGB，输出隐式四叉树。支持 **Meshopt / Draco** 几何压缩与 **JPEG / WebP / 原生 KTX2** 纹理压缩。

## 核心特性

| 特性 | 说明 |
| --- | --- |
| OBJ / glTF / GLB → 3D Tiles | 隐式八叉树，按模型包围盒自动生成 LOD（粗层级默认开启保边界网格简化），`refine` 为 `REPLACE`。支持读取含 Draco / Meshopt 的 GLB |
| OSGB → 3D Tiles | 轻量并发扫描 `metadata.xml` 与 `.osgb`，沿 PagedLOD 生成隐式四叉树，带跨瓦片纹理去重缓存。支持 WGS84 UTM（EPSG:326xx / 327xx） |
| 并行单张图集 | 源贴图解码到 `SharedArrayBuffer` 后由全部 Worker 并行重排 UV 岛与烘焙；稀疏瓦片按 1:1 原精度自动收缩为最小 2 的幂次尺寸，默认最细 `2048`（可调至 `4096`），向上逐级减半，最低 `128` |
| Meshopt / Draco 几何压缩 | 默认使用 `EXT_meshopt_compression` + `KHR_mesh_quantization`（编码与 Cesium 解码均极快，CesiumJS 1.97+ 原生支持）；也支持 `--compression draco`（`KHR_draco_mesh_compression`）或 `none`。材质 unlit、双面 |
| 原生高速 KTX2 纹理压缩 | 默认输出 JPEG（质量 75）。开启 `--texture-format ktx2` 时优先调用内置/本机原生 Khronos `ktx` CLI（多线程 SIMD 管道直编，无临时文件），缺失时自动回退 WASM。支持 ETC1S（默认 `--ktx-level 0`、`--ktx2-quality 128`）与 UASTC + Zstandard |
| 自动识别输入朝向 | 自动识别 OBJ / GLB 原始向上轴（含 `CESIUM_RTC` 扩展与地形包围盒特征检测），使用者只需关心输出方向 `--up`：不传时统一按 `y`（Cesium 标准）输出，传入 `z` 则所有输入模型切完统一 Z 轴向上 |
| 地理定位 | OBJ / glTF 用 `--longitude`、`--latitude`、`--height` 定位局部原点 `(0,0,0)`；OSGB 自动读取 `metadata.xml` 的 `SRSOrigin` 并补偿 UTM 子午线收敛角 |

## 技术栈

| 部分 | 使用 |
| --- | --- |
| 语言与运行时 | TypeScript，Node.js 18+，`worker_threads` + `SharedArrayBuffer` 满核并行 |
| glTF 读写与几何压缩 | `@gltf-transform/core`、`extensions`、`functions`，`meshoptimizer`，`draco3dgltf` |
| 贴图解码与缩放 | `sharp`（libvips 原生库） |
| KTX2 编码 | 优先原生 Khronos `KTX-Software`（`ktx` CLI，`stdin/stdout` 原始像素直编），自动回退 `@loaders.gl/textures` Basis Universal WASM |
| 瓦片格式 | 3D Tiles 1.1 implicit tiling，`EXT_meshopt_compression` / `KHR_draco_mesh_compression`，`KHR_mesh_quantization`，`KHR_materials_unlit`，可选 `KHR_texture_basisu` |

## 环境

- Node.js 18 或更高
- 带贴图的 `.obj`（含 `.mtl` 和 `map_Kd`），或带底色贴图的 `.glb` / `.gltf`
- 或一个 OSGB 目录：根上有 `metadata.xml` 和入口 `.osgb`，分页文件在子目录中

## 安装

```bash
npm install
npm run build
```

直接运行：

```bash
node dist/cli.js --input model.obj --output ./tiles
node dist/cli.js --input model.glb --output ./tiles --texture-format ktx2
node dist/cli.js --input D:\terra_osgbs\terra_osgbs --output D:\terra_osgbs\tiles-quad --texture-format ktx2
```

## 发布包

其他机器不需要安装 Node，也不需要执行 `npm install`。按平台各打一份：

```bash
npm run pack:win
npm run pack:linux
```

产物在 `release/mesh-to-tiles-win-x64` 和 `release/mesh-to-tiles-linux-x64`（若 `bin/<os>-<cpu>/` 下存在原生 `ktx` 二进制会自动一并打包）。

Windows：

```text
mesh-to-tiles.cmd --input model.obj --output ./tiles --longitude 109.40 --latitude 34.03 --height 0
```

Linux：

```bash
chmod +x mesh-to-tiles
./mesh-to-tiles --input model.obj --output ./tiles --longitude 109.40 --latitude 34.03 --height 0
```

或链接到全局命令：

```bash
npm link
mesh-to-tiles --input model.obj --output ./tiles
```

## 用法

```bash
# OBJ / GLB 切片（默认 JPEG + Meshopt）
mesh-to-tiles --input model.glb --output ./tiles --longitude 109.40388330 --latitude 34.03154500 --height 0

# OBJ / GLB 输出 KTX2（ETC1S，体积小、显存省）
mesh-to-tiles --input model.obj --output ./tiles --texture-format ktx2

# 极速 KTX2（UASTC 档位 0 + Zstd）
mesh-to-tiles --input model.obj --output ./tiles --texture-format ktx2 --ktx2-uastc --ktx2-quality 0 --ktx2-zstd-level 3

# OSGB 倾斜摄影转 3D Tiles 1.1（KTX2）
mesh-to-tiles --input D:\terra_osgbs\terra_osgbs --output D:\terra_osgbs\tiles-quad --texture-format ktx2
```

### 方向说明（`--up`）

- 程序会**自动判断输入模型的原始向上轴**（包括常见的 Y-up 标准 glTF、以及 ODM / 实景三维导出的 Z-up GLB 与 OBJ），一般无需手动指定输入朝向。
- 你只需要关心输出方向 `--up`：
  - **`--up y`（默认）**：符合 3D Tiles 1.1 / glTF 2.0 规范，CesiumJS 加载时会自动旋转到东北天 Z-up，模型水平正放。
  - **`--up z`**：所有输入模型（OBJ / GLB / OSGB）切完后的瓦片 `.glb` 顶点均统一保持 Z 轴向上。
- `tileset.json` 的包围盒与东北天 `transform` 始终保持 Z 轴向上、单位米。

### 参数

| 参数 | 说明 | 默认 |
| --- | --- | --- |
| `--input` | `.obj`、`.glb`、`.gltf`，或含 `metadata.xml` 的 OSGB 目录 | 必填 |
| `--output` | 输出目录，每次运行会先清空 | 必填 |
| `--up y\|z` | 输出 glTF 瓦片的向上轴（OBJ、glTF、OSGB 行为完全一致） | `y` |
| `--input-up auto\|y\|z` | 输入模型向上轴覆盖项（一般无需填写，默认自动识别） | `auto` |
| `--compression` | 几何压缩方式：`meshopt`、`draco` 或 `none` | `meshopt` |
| `--simplify` / `--no-simplify` | OBJ / glTF 粗层级保边界网格简化（默认开启） | 开启 |
| `--leaf-size` | OBJ / glTF 最细格子边长，米 | `40` |
| `--leaf-error` | OBJ / glTF 最细层级的 `geometricError`，米 | `1` |
| `--max-levels` | OBJ / glTF 层级数上限 | `6` |
| `--longitude` | OBJ / glTF 局部原点经度，度 | 不写 |
| `--latitude` | OBJ / glTF 局部原点纬度，度 | 不写 |
| `--height` | OBJ / glTF 局部原点 WGS84 椭球高，米 | `0` |
| `--texture-format` | 贴图格式：`jpeg`、`webp` 或 `ktx2` | `jpeg` |
| `--no-ktx2` | 强制使用 JPEG | 默认已是 JPEG |
| `--texture-quality` | JPEG / WebP 质量，1–100 | `75` |
| `--fine-texture-quality` | 最细一层的 JPEG / WebP 质量，0 表示沿用 `--texture-quality` | `0` |
| `--max-texture-size` | 贴图边长上限，0 表示不限制 | `2048` |
| `--ktx2-quality` | ETC1S 为 1–255，UASTC 为 0–4 | ETC1S `128` / UASTC `1` |
| `--ktx2-uastc` | KTX2 使用 UASTC（画质更高、编码更快、体积较大） | 关闭 |
| `--ktx2-zstd-level` | UASTC 的 Zstandard 压缩等级，0 关闭，1–22 打开 | `0` |
| `--ktx-level` | ETC1S 压缩力度，0–6（0 最快） | `0` |
| `--ktx-path` | 指定原生 `ktx` 可执行文件路径（不传时自动探测） | 自动 |
| `--ktx2-threads` | 并发 Worker 数量，0 为自动使用全部 CPU 核心 | `0` |

## OSGB

目录里需要 `metadata.xml`（`SRS` 或 `CoordSys`，以及 `SRSOrigin`）和至少一个 `.osgb`。`metadata.xml` 可以在传入目录、数据目录或上一级。坐标系支持 WGS84 UTM（EPSG:326xx / EPSG:327xx），`SRSOrigin` 自动反算为经纬度与局部雅可比 ECEF 变换矩阵。

输入目录会自动定位数据：目录本身没有 `.osgb` 时，会进入唯一子目录或名为 `Data` 的子目录。根文件按 `Data.osgb`、`tileset.osgb`、`Block.osgb` 顺序选取；都没有时，若全为数字文件名则选最短者，否则读取全部根 `.osgb`。

OSGB 使用隐式四叉树，贴图按离最细层距离限制边长：最细层 `2048`，上一层 `1024`，更粗层级 `512`（同样受 `--max-texture-size` 限制）。

## 输出结构

OBJ / glTF：

```text
tiles/
  tileset.json
  tiles/{level}/{x}/{y}/{z}.glb
  subtrees/0/0/0/0.subtree
```

OSGB：

```text
tiles/
  tileset.json
  tiles/{level}/{x}/{y}.glb
  subtrees/0/0/0.subtree
```

`tileset.json` 为 3D Tiles 1.1，`refine` 为 `REPLACE`。OBJ / glTF 的 `subdivisionScheme` 为 `OCTREE`，OSGB 为 `QUADTREE`。单个 subtree 覆盖全部层级。

## 许可

[MIT](LICENSE)
