from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / 'docs' / '展示素材'
OUT.mkdir(parents=True, exist_ok=True)
im = Image.new('RGB', (1800, 1700), '#F2F7F6')
d = ImageDraw.Draw(im)
def font(size, bold=False):
    return ImageFont.truetype('C:/Windows/Fonts/msyhbd.ttc' if bold else 'C:/Windows/Fonts/msyh.ttc', size)
def txt(x,y,s,size=28,color='#193B3A',bold=False):
    d.text((x,y), s, font=font(size,bold), fill=color)
def card(box):
    d.rounded_rectangle(box, radius=22, fill='white', outline='#D9E6E2', width=2)

txt(64,42,'智云 AI',54,bold=True)
txt(350,63,'研发工具链 · 项目成果概览',30)
txt(66,124,'真实产品界面  /  已交付代码与文档  /  可追溯工程证据',26,'#577674')

card((60,195,1292,1210))
txt(88,216,'01  网页平台：检查、审查与发布',30,bold=True)
src=Image.open(ROOT/'docs/stages/evidence/publication-1280.png').convert('RGB')
# Preserve the authentic full-page capture without changing its contents.
src.thumbnail((1156,895),Image.Resampling.LANCZOS)
im.paste(src,(60+(1232-src.width)//2,285))

card((1320,195,1740,1210))
txt(1348,216,'02  窄屏适配',30,bold=True)
mob=Image.open(ROOT/'docs/stages/evidence/publication-390.png').convert('RGB')
mob.thumbnail((360,895),Image.Resampling.LANCZOS)
im.paste(mob,(1320+(420-mob.width)//2,285))

card((60,1240,880,1590))
txt(90,1266,'03  可交付的软件组件',31,bold=True)
for y,title,sub in [(1330,'Web + API','前端交互与后端业务接口'),(1410,'Worker + CLI','检查执行与本地受控开发'),(1490,'最新版源码包','包含依赖锁文件、启动脚本与测试入口')]:
    d.rounded_rectangle((90,y+8,100,y+43),radius=4,fill='#00968D')
    txt(120,y,title,28,bold=True)
    txt(120,y+39,sub,22,'#577674')

card((910,1240,1740,1590))
txt(940,1266,'04  配套文档与验证材料',31,bold=True)
for y,title,sub in [(1330,'使用与接口说明','平台使用说明 · 模型连接接口 · OpenAPI'),(1410,'自动化测试与验收记录','API / CLI / 执行器 / 浏览器流程'),(1490,'研发交付证据','检查日志 · 发布快照 · Markdown 导出')]:
    d.rounded_rectangle((940,y+8,950,y+43),radius=4,fill='#00968D')
    txt(970,y,title,28,bold=True)
    txt(970,y+39,sub,22,'#577674')

txt(64,1620,'界面来源：2026-10-28 实际浏览器验收截图；非当日新增功能截图。',22,'#577674')
txt(64,1654,'本图展示原型与交付材料，不代表真实模型、跨平台或生产环境已全部验收。',22,'#577674')
dest=OUT/'智云AI_项目成果缩略图.png'
im.save(dest)
print(dest)
