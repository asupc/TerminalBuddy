package com.terminalbuddy.android.data

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test

class ProjectVisibilityTest {
    @Test
    fun `hidden names exclude projects and profiles before group seeding`() = runBlocking {
        val visibility = loadProjectVisibility { path, body ->
            assertEquals(listOf("desktop", "invoke", "read_client_data"), path)
            assertEquals(JsonPrimitive("settings"), body["key"])
            JsonPrimitive("""{"hiddenProjects":["私有","默认","旧分组"],"other":true}""")
        }
        val visible = AiProject("公开", "/work")
        assertEquals(listOf(visible), visibility.projects(listOf(AiProject("私有", "/work"), visible)))
        val profile = ServerProfile("1", "启动", "公开")
        assertEquals(listOf(profile), visibility.profiles(listOf(
            profile, ServerProfile("2", "命令", " 私有 "), ServerProfile("3", "未分组"),
            ServerProfile("4", "仅有配置", "旧分组"),
        )))
    }

    @Test
    fun `missing settings or empty hidden list keeps projects visible`() = runBlocking {
        val projects = listOf(AiProject("默认", "/work"))
        for (settings in listOf(JsonNull, JsonPrimitive("{}"), JsonPrimitive("""{"hiddenProjects":[]}"""))) {
            val visibility = loadProjectVisibility { _, _ -> settings }
            assertEquals(projects, visibility.projects(projects))
        }
    }
}
