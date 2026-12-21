plugins {
    alias(libs.plugins.kotlin.multiplatform) apply false
    alias(libs.plugins.kotlin.serialization) apply false
    alias(libs.plugins.android.library) apply false
    alias(libs.plugins.android.application) apply false
}

allprojects {
    group = "org.hypersona.client"
    version = providers.gradleProperty("hypersona.version").get()

    // Every build resolves the same versions. After a dependency change: ./gradlew lockDependencies --write-locks
    dependencyLocking { lockAllConfigurations() }

    val lockable = configurations
    tasks.register("lockDependencies") {
        notCompatibleWithConfigurationCache("it resolves every configuration")
        doFirst { require(gradle.startParameter.isWriteDependencyLocks) { "Run this with --write-locks" } }
        doLast { lockable.filter { it.isCanBeResolved }.forEach { it.incoming.resolutionResult.root } }
    }
}
