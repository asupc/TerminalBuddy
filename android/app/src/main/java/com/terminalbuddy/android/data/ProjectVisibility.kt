package com.terminalbuddy.android.data

import kotlinx.serialization.json.*

/** 与桌面端共用 settings.hiddenProjects，按项目名而非目录匹配。 */
internal class ProjectVisibility(private val hidden: Set<String>) {
    fun projects(items: List<AiProject>) = items.filterNot { it.name in hidden }

    // 终端配置页还会按分组补齐项目，隐藏组的配置也必须一起过滤。
    fun profiles(items: List<ServerProfile>) = items.filterNot { it.projectName in hidden }
}

internal suspend fun loadProjectVisibility(
    post: suspend (List<String>, JsonObject) -> JsonElement,
): ProjectVisibility {
    val raw = post(listOf("desktop", "invoke", "read_client_data"), jsonBody { put("key", "settings") })
    // read_client_data 返回 JSON 字符串；尚未保存过设置时返回 null。
    val settings = raw.jsonPrimitive.contentOrNull ?: return ProjectVisibility(emptySet())
    val names = ApiJson.parseToJsonElement(settings).jsonObject["hiddenProjects"].asArray()
    return ProjectVisibility(names.mapNotNullTo(mutableSetOf()) {
        (it as? JsonPrimitive)?.takeIf { name -> name.isString }?.content?.takeIf(String::isNotBlank)
    })
}
