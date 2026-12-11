import 'dart:convert';
import 'dart:io';

import 'package:turso_dart/turso_dart.dart';

// 服务器验收专用。在空目录运行，通过 stdin 接收隔离账号的会话，不输出凭据或笔记内容。
void main(List<String> args) {
  final config = jsonDecode(stdin.readLineSync()!) as Map<String, dynamic>;
  final port = config['port'] as int;
  final endpoint = 'http://127.0.0.1:$port';
  Database open(String name) => connectSync(
    SyncDbConfig(
      '$name.db',
      remoteUrl: endpoint,
      clientName: name,
      authToken: config[name] as String,
      bootstrapIfEmpty: false,
    ),
  );

  final desktop = open('desktop');
  if (args.single == 'revoked') {
    edit(desktop, 'pending');
    for (final operation in [desktop.push, desktop.pull]) {
      try {
        operation();
      } catch (error) {
        if (error.toString().contains('401')) continue;
        throw StateError('SDK 收到的并非预期的 401');
      }
      throw StateError('已撤销的设备仍能同步');
    }
    stdout.writeln('已撤销设备的 SDK 推送和拉取均被拒绝（401）。');
    return;
  }

  if (args.single != 'sync') throw ArgumentError('未知测试场景');
  final phone = open('phone');
  final other = open('other');
  createNote(phone, 'first');
  phone.push();
  desktop.pull();
  expectNote(desktop, 'first');
  phone.pull();
  edit(phone, 'phone edit');
  edit(desktop, 'desktop edit');
  phone.push();
  desktop.push();
  phone.pull();
  desktop.pull();
  expectNote(phone, 'desktop edit');
  expectNote(desktop, 'desktop edit');
  // 第二账号在同名表使用相同主键，反向检查第一个账号也看不到它的写入。
  other.pull();
  createNote(other, 'separate');
  other.push();
  other.pull();
  phone.pull();
  expectNote(other, 'separate');
  expectNote(phone, 'desktop edit');
  stdout.writeln('SDK 双设备推拉、同字段最后推送生效及同主键的两账号隔离通过。');
}

void createNote(Database replica, String text) {
  final connection = replica.connect();
  connection.execute(
    'CREATE TABLE notes(id TEXT PRIMARY KEY, body TEXT NOT NULL)',
  );
  connection.execute(
    'INSERT INTO notes VALUES (?, ?)',
    params: Params.positional(['test', text]),
  );
}

void edit(Database replica, String text) {
  replica.connect().execute(
    'UPDATE notes SET body = ? WHERE id = ?',
    params: Params.positional([text, 'test']),
  );
}

void expectNote(Database replica, String expected) {
  final rows = replica.connect().query('SELECT body FROM notes');
  if (rows.length != 1 || rows.single['body'] != expected) {
    throw StateError('副本笔记与预期不符');
  }
}
