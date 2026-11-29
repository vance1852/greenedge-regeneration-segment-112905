# 电动货运试验的回收能量归段与补传

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

span 左闭右开，power 为无单位合成平均值，负号表示回收。packNet 为净量，不能代表毛回收。swap 发生后 boot 递增，seq 仅 boot 内唯一。

## 读取资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。测试只用回环地址重新传送字节。channel 标明记录种类，session 是来源局部键，record 为原记录。分片边界没有消息含义。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。
