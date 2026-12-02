Placeholder file so `//go:embed bin/*` compiles on a clean repository checkout.

Before building a standalone Windows release binary, place the 3 native helper
executables from WMPFWorkbench-go (https://github.com/yiyihuohuo/WMPFWorkbench-go)
into this directory (gitignored):
  - wmpfhost_integrated.exe
  - wxapkg-dump.exe
  - wmpf-observer.exe
