# gov 环境工具与依赖锁定（T7.1 / P0.5）。
#
# 边界裁定（已定，不重开）：Nix 只锁工具与依赖的版本；文件权限隔离与资源
# 限制仍由 Docker 双层挂载 + create.sh 固定参数承担（deploy/README.md）。
# 本 flake 不做任何 chmod/ulimit/权限语义，也不进入容器镜像。
#
# 工具面是宿主侧任务工具锁定：nodejs_24 与容器 Node 24 主版本对齐，git/jj/
# ripgrep 为 gov 工作流宿主侧新增（超集而非镜像）。容器镜像工具面的真源是
# deploy/docker/Dockerfile，两者独立演进、不联动。增删工具 = 显式改
# toolPackageNames（单一真源），随后在有 nix 的宿主上重锁 flake.lock 并提交。
#
# nixpkgs 用分支 ref + 提交入库的 flake.lock 锁定 rev：评估始终吃锁定
# 版本，不追分支头；升级走显式 `nix flake update`（见 README）。
{
  description = "gov task environment: pinned tools and dependencies only";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-25.05";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAllSystems = nixpkgs.lib.genAttrs systems;

      # 工具名单单一真源：probe 自检、devShell、buildEnv 三处都从这里取。
      toolPackageNames = [ "nodejs_24" "git" "jujutsu" "ripgrep" ];

      pkgsFor = system: nixpkgs.legacyPackages.${system};

      # 任务可执行工具聚合（gc root 登记的实际闭包）。/libexec 必须链接：
      # git 的 remote-https 等子命令住在 libexec，只链接 /bin 会得到一个
      # 跑不了 fetch/push 的假 git。
      govTaskTools = system:
        let pkgs = pkgsFor system; in
        pkgs.buildEnv {
          name = "gov-task-tools";
          paths = map (name: pkgs.${name}) toolPackageNames;
          pathsToLink = [ "/bin" "/lib" "/libexec" ];
        };

    in
    {
      packages = forAllSystems (system: {
        gov-task-tools = govTaskTools system;
        default = govTaskTools system;
      });

      devShells = forAllSystems (system:
        let
          # 无 shellHook：环境说明在 deploy/nix/README.md，不在每次进入
          # shell 时打印（-c 探针输出必须只有探针自己的行）。
          shell = (pkgsFor system).mkShell {
            packages = map (name: (pkgsFor system).${name}) toolPackageNames;
          };
        in
        { gov = shell; default = shell; });

      # 静态自检面：gov-nix preflight 在不实例化任何包的情况下评估这里，
      # 核对工具属性名仍然存在于锁定的 nixpkgs（typo / 更名早失败）。
      # 只做 attr 存在性判断（? 运算符），不强制取值，无 IFD、无构建。
      probe = {
        inherit systems toolPackageNames;
        results = forAllSystems (system:
          let legacy = nixpkgs.legacyPackages.${system}; in
          builtins.listToAttrs (map
            (name: { inherit name; value = legacy ? ${name}; })
            toolPackageNames));
      };
    };
}
