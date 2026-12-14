import 'dart:convert';
import 'dart:typed_data';

import 'package:crdt_lf/crdt_lf.dart';

const syncProtocolVersion = '1';
const syncProtocolHeader = 'x-folinel-sync-version';

Map<String, Object?> encodePushRequest({
  required List<Change> changes,
  Snapshot? snapshot,
}) => {
  'changes': [for (final change in changes) base64Encode(change.toBytes())],
  if (snapshot != null) 'snapshot': base64Encode(snapshot.toBytes()),
};

({List<Change> changes, Snapshot? snapshot}) decodePushRequest(
  Map<String, Object?> json,
) {
  final rawChanges = json['changes'];
  if (rawChanges is! List) {
    throw const FormatException('缺少 changes 字段');
  }
  final changes = <Change>[
    for (final item in rawChanges)
      Change.fromBytes(Uint8List.fromList(base64Decode(item as String))),
  ];
  final rawSnapshot = json['snapshot'];
  final snapshot = rawSnapshot is String
      ? Snapshot.fromBytes(Uint8List.fromList(base64Decode(rawSnapshot)))
      : null;
  return (changes: changes, snapshot: snapshot);
}

Map<String, Object?> encodePushResponse({
  required VersionVector versionVector,
  required bool changed,
}) => {
  'versionVector': base64Encode(versionVector.toBytes()),
  'changed': changed,
};

({VersionVector versionVector, bool changed}) decodePushResponse(
  Map<String, Object?> json,
) {
  final rawVector = json['versionVector'];
  if (rawVector is! String) {
    throw const FormatException('缺少 versionVector 字段');
  }
  return (
    versionVector: VersionVector.fromBytes(
      Uint8List.fromList(base64Decode(rawVector)),
    ),
    changed: json['changed'] == true,
  );
}

Map<String, Object?> encodePullRequest({
  required VersionVector versionVector,
}) => {'versionVector': base64Encode(versionVector.toBytes())};

VersionVector decodePullRequest(Map<String, Object?> json) {
  final rawVector = json['versionVector'];
  if (rawVector is! String) {
    throw const FormatException('缺少 versionVector 字段');
  }
  return VersionVector.fromBytes(Uint8List.fromList(base64Decode(rawVector)));
}

Map<String, Object?> encodePullResponse({
  required VersionVector versionVector,
  required List<Change> changes,
  Snapshot? snapshot,
}) => {
  'versionVector': base64Encode(versionVector.toBytes()),
  'changes': [for (final change in changes) base64Encode(change.toBytes())],
  if (snapshot != null) 'snapshot': base64Encode(snapshot.toBytes()),
};

({VersionVector versionVector, List<Change> changes, Snapshot? snapshot})
decodePullResponse(Map<String, Object?> json) {
  final rawVector = json['versionVector'];
  final rawChanges = json['changes'];
  if (rawVector is! String || rawChanges is! List) {
    throw const FormatException('无效的同步拉取响应');
  }
  final rawSnapshot = json['snapshot'];
  return (
    versionVector: VersionVector.fromBytes(
      Uint8List.fromList(base64Decode(rawVector)),
    ),
    changes: [
      for (final item in rawChanges)
        Change.fromBytes(Uint8List.fromList(base64Decode(item as String))),
    ],
    snapshot: rawSnapshot is String
        ? Snapshot.fromBytes(Uint8List.fromList(base64Decode(rawSnapshot)))
        : null,
  );
}
