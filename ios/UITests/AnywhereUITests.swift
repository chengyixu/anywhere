import XCTest

/// Runs only against the explicitly launched local contract server, never a production core.
final class AnywhereUITests: XCTestCase {
    @MainActor func testNativeProjectChatSearchRegistryAndDisconnect() throws {
        let app = XCUIApplication()
        app.launch()
        let origin = app.textFields["coreOrigin"]
        XCTAssertTrue(origin.waitForExistence(timeout: 10))
        origin.tap()
        origin.typeText("http://127.0.0.1:18769")
        let token = app.secureTextFields["accessToken"]
        token.tap()
        token.typeText("native-ui-test")
        app.buttons["connect"].tap()
        let project = app.buttons["Native UI project"]
        XCTAssertTrue(project.waitForExistence(timeout: 10))
        project.tap()
        let thread = app.buttons["Native UI thread"]
        XCTAssertTrue(thread.waitForExistence(timeout: 5))
        thread.tap()
        let draft = app.textFields["messageDraft"]
        XCTAssertTrue(draft.waitForExistence(timeout: 5))
        draft.tap()
        draft.typeText("Preserve this idea across devices")
        app.buttons["sendMessage"].tap()
        XCTAssertTrue(app.staticTexts["Durable native reply"].waitForExistence(timeout: 15))
        app.buttons["addAttachment"].tap()
        XCTAssertTrue(app.buttons["Cancel"].waitForExistence(timeout: 5))
        app.buttons["Cancel"].tap()
        XCTAssertTrue(draft.waitForExistence(timeout: 5))
        attach(app, name: "Native thread with durable reply")
        app.tabBars.buttons["Search"].tap()
        let query = app.searchFields.firstMatch
        XCTAssertTrue(query.waitForExistence(timeout: 5))
        query.tap()
        query.typeText("risk")
        app.buttons["Search context"].tap()
        let hit = app.buttons.containing(.staticText, identifier: "那个手机上说的风控想法").firstMatch
        XCTAssertTrue(hit.waitForExistence(timeout: 5))
        hit.tap()
        XCTAssertTrue(app.navigationBars["Original context"].waitForExistence(timeout: 5))
        app.buttons["Provenance"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["archive-1"].firstMatch.waitForExistence(timeout: 3))
        attach(app, name: "Original archive provenance")
        app.buttons["Done"].tap()
        app.tabBars.buttons["Registry"].tap()
        XCTAssertTrue(app.buttons["Native session bindings"].waitForExistence(timeout: 5))
        app.buttons["Native session bindings"].tap()
        XCTAssertTrue(app.navigationBars["Native sessions"].waitForExistence(timeout: 3))
        app.tabBars.buttons["Settings"].tap()
        XCTAssertTrue(app.staticTexts["Live core health"].waitForExistence(timeout: 5))
        app.buttons["Disconnect"].tap()
        app.sheets.buttons["Disconnect"].tap()
        XCTAssertTrue(app.textFields["coreOrigin"].waitForExistence(timeout: 5))
    }
    @MainActor private func attach(_ app: XCUIApplication, name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
